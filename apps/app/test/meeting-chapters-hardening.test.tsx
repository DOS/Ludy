// SPDX-License-Identifier: AGPL-3.0-only
// The chapters card (#11533): one org's late answer never reaches another org's card, the lines of a transcript are read once each and shown as clean text, a refusal is found wherever the error
// carries it, a read that failed can be tried again (one try at a time) without losing what the recorder typed, and every control is 44 px on a phone.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Chapters } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Input = Record<string, unknown>;
const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  org: 'org-a' as string | null,
  calls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  handlers: {} as Record<string, (input: Record<string, unknown>) => Promise<unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const run = async (path: string[], input: Input) => {
    const route = path.join('.');
    state.calls.push({ route, input });
    return (await state.handlers[route]?.(input)) ?? {};
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts: { input: Input }) => ({ queryKey: [...path, opts.input], queryFn: () => run(path, opts.input) });
        if (prop === 'key') return (opts: { input: Input }) => [...path, opts.input];
        if (prop === 'call') return (input: Input) => run(path, input);
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: String, getCurrentOrg: () => state.org, extractMeetingTranscriptDocx: vi.fn() };
});

const harness = createScopedDomHarness();
harness.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await harness.teardownScopedDom();

const { MeetingChapters } = await import('../src/components/meeting-chapters.tsx');

const t = en.meetings.chapters;
const GET = 'meetings.results.chaptersGet';
const SAVE = 'meetings.results.chaptersSave';
const RUN = 'meetings.results.chaptersRun';
const COPY = 'meetings.results.chaptersCopy';
const REVIEW = 'meetings.results.review';
const STATUS = 'meetings.results.chaptersStatus';
const TRANSCRIPT = 'meetings.transcript.get';

const chapter = (id: string, title: string, startSeconds: number, tainted = false): Chapter => ({ id, position: 1, title, startSeconds, tainted });
const answer = (over: Partial<Chapters> = {}): Chapters => ({ meetingId: 'm1', draft: [], published: [], draftVersion: 'v1', ...over });
const segment = (startSeconds: number, text: string) => ({ id: `s${startSeconds}`, startSeconds, endSeconds: 5000, speakerLabel: 'Lan', text, stage: 'published', corrected: false, source: 'ludy' });
const transcript = (segments: unknown[]) => ({ meetingId: 'm1', isRecorder: true, stage: 'published', segments });

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// The reads of a meeting whose transcript has two lines, with Vy off unless a test says otherwise.
function serve(chapters: () => Chapters, segments: unknown[] = [segment(0, 'Hello'), segment(10.4, 'Pricing')], vy = false): void {
  state.handlers[GET] = async () => chapters();
  state.handlers[TRANSCRIPT] = async () => transcript(segments);
  state.handlers[STATUS] = async () => ({ meetingId: 'm1', enabled: vy, reason: vy ? null : 'off' });
}

const callsOf = (route: string) => state.calls.filter((c) => c.route === route);
const byId = (root: FakeDomNode, id: string) => root.querySelector(`[data-testid="${id}"]`);
const button = (root: FakeDomNode, text: string): FakeDomNode => {
  const found = root.querySelectorAll('button').find((b) => b.textContent.trim() === text);
  if (!found) throw new Error(`No button "${text}"`);
  return found;
};
const titleInput = (root: FakeDomNode) => byId(root, 'chapter-row')?.querySelector('input') ?? null;

function click(node: FakeDomNode | null): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const setValue = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function type(node: FakeDomNode | null, value: string): void {
  if (!node) throw new Error('Expected an input');
  if (node.type === '') node.type = 'text';
  setValue.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

// React Query tells its observers in a macrotask, so a step is let through a few of them.
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 1));
};
const run = (fn: () => void) =>
  act(async () => {
    fn();
    await settle();
  });

function mount(props: { isRecorder?: boolean; onJump?: (seconds: number) => void } = {}) {
  const body = harness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  harness.setMountedRoot(root);
  const render = (redactedEpoch = 0) =>
    run(() => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
            <MeetingChapters meetingId="m1" isRecorder={props.isRecorder ?? true} onJump={props.onJump ?? (() => undefined)} redactedEpoch={redactedEpoch} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  return { container, render };
}

// What the app does on a switch: the API names the other org and the cache of the old one is dropped.
function switchOrg(): void {
  state.client.clear();
  state.org = 'org-b';
}

afterEach(async () => {
  await harness.teardownScopedDom();
  state.client.clear();
  state.org = 'org-a';
  state.calls = [];
  state.handlers = {};
});

describe('one org per card', () => {
  it('starts the editor over when the org changes under the same meeting, and drops the old save', async () => {
    const late = deferred();
    serve(() => answer({ draft: [chapter('c1', state.org === 'org-a' ? 'From A' : 'From B', 0)] }));
    state.handlers[SAVE] = () => late.promise;
    const { container, render } = mount();
    await render();
    await run(() => type(titleInput(container), 'Typed in A'));
    await run(() => click(button(container, t.save)));
    expect(callsOf(SAVE)).toHaveLength(1);

    switchOrg();
    await render();
    expect(titleInput(container)?.value).toBe('From B');
    expect(titleInput(container)?.disabled).toBe(false);
    const reads = callsOf(GET).length;

    await run(() => late.resolve({}));
    expect(callsOf(GET)).toHaveLength(reads);
    expect(container.textContent).not.toContain(t.saved);
    expect(titleInput(container)?.value).toBe('From B');
  });

  it('does not refresh the other org when the old save is refused as stale', async () => {
    const late = deferred();
    serve(() => answer({ draft: [chapter('c1', 'Opening', 0)] }));
    state.handlers[SAVE] = () => late.promise;
    const { container, render } = mount();
    await render();
    await run(() => type(titleInput(container), 'Edited'));
    await run(() => click(button(container, t.save)));
    switchOrg();
    await render();
    const reads = callsOf(GET).length;
    await run(() => late.reject({ code: 'DRAFT_STALE' }));
    expect(callsOf(GET)).toHaveLength(reads);
    expect(byId(container, 'load-error')).toBeNull();
  });

  it('drops the old copy and the old confirmation', async () => {
    const lateCopy = deferred();
    const lateReview = deferred();
    serve(() => answer({ draft: [chapter('c1', 'By Vy', 0, true)] }), undefined, true);
    state.handlers[RUN] = async () => ({ state: 'ready', runId: 'r1', errorCode: null });
    state.handlers[COPY] = () => lateCopy.promise;
    state.handlers[REVIEW] = () => lateReview.promise;
    const { container, render } = mount();
    await render();
    await run(() => click(button(container, t.vy.start)));
    await run(() => click(button(container, t.vy.copy)));
    await run(() => click(button(container, t.confirm)));
    expect(callsOf(COPY)).toHaveLength(1);
    expect(callsOf(REVIEW)).toHaveLength(1);

    switchOrg();
    await render();
    expect(byId(container, 'vy-chapters-ready')).toBeNull();
    const reads = callsOf(GET).length;
    await run(() => {
      lateCopy.resolve({});
      lateReview.resolve({});
    });
    expect(callsOf(GET)).toHaveLength(reads);
    expect(container.textContent).not.toContain(t.vy.copied);
  });

  it('sends nothing from a card of the old org that is still on screen', async () => {
    serve(() => answer({ draft: [chapter('c1', 'By Vy', 0, true)] }), undefined, true);
    const { container, render } = mount();
    await render();
    await run(() => type(titleInput(container), 'Edited'));
    state.org = 'org-b';
    await run(() => click(button(container, t.save)));
    await run(() => click(button(container, t.vy.start)));
    await run(() => click(button(container, t.confirm)));
    expect([...callsOf(SAVE), ...callsOf(RUN), ...callsOf(REVIEW)]).toEqual([]);
  });
});

describe('the lines a chapter may start at', () => {
  it('offers each whole second once, skips a time that is none, and keeps the text clean', async () => {
    serve(() => answer({ draft: [chapter('c1', 'Opening', 0)] }), [
      segment(0, 'Hel\u200Blo\u202E there'),
      segment(0.9, 'Same second'),
      segment(Number.NaN, 'No time'),
      segment(-3, 'Before the start'),
      segment(Number.POSITIVE_INFINITY, 'Never'),
      segment(12, `${'a'.repeat(59)}😀 and more`),
      segment(20, `${'b'.repeat(60)}`),
    ]);
    const { container, render } = mount();
    await render();
    const options = byId(container, 'chapter-row')!.querySelectorAll('option').map((o) => o.textContent);
    expect(options).toEqual([t.lineLabel, '0:00 · Hello there', `0:12 · ${'a'.repeat(59)}😀…`, `0:20 · ${'b'.repeat(60)}`]);
  });

  it('does not save a title nobody can see, and sends any other title as it was typed', async () => {
    serve(() => answer({ draft: [chapter('c1', 'Opening', 0)] }));
    state.handlers[SAVE] = () => Promise.reject({ code: 'CHAPTER_TITLE_CONTROL' });
    const { container, render } = mount();
    await render();
    await run(() => type(titleInput(container), '\u200B\u2060 \u3164'));
    expect(button(container, t.save).disabled).toBe(true);
    await run(() => type(titleInput(container), 'Pri\u200Bcing'));
    await run(() => click(button(container, t.save)));
    expect(callsOf(SAVE).map((c) => c.input.chapters)).toEqual([[{ title: 'Pri\u200Bcing', startSeconds: 0 }]]);
    expect(container.textContent).toContain(t.errors.CHAPTER_TITLE_CONTROL);
  });
});

describe('the published list', () => {
  it('shows a title without its invisible characters and jumps only to a real time', async () => {
    const onJump = vi.fn();
    serve(() => answer({ published: [chapter('c1', 'Pri\u202Ecing', 10), chapter('c2', 'No time', Number.NaN)] }));
    const { container, render } = mount({ isRecorder: false, onJump });
    await render();
    const items = byId(container, 'chapter-list')!.querySelectorAll('button');
    expect(items.map((b) => b.textContent)).toEqual(['0:10Pricing', '0:00No time']);
    expect(items.map((b) => b.disabled)).toEqual([false, true]);
    await run(() => click(items[0]!));
    expect(onJump.mock.calls).toEqual([[10]]);
  });
});

describe('a refusal, wherever the error carries it', () => {
  const hostile = (rest: Record<string, unknown>) =>
    Object.defineProperty({ ...rest }, 'code', {
      get: () => {
        throw new Error('no reading');
      },
    });
  it.each([
    ['its data', { data: { code: 'CHAPTER_DUPLICATE_SECOND' } }],
    ['the data of its data', { code: 'INTERNAL', data: { data: { code: 'CHAPTER_DUPLICATE_SECOND' } } }],
    ['its cause', { cause: { code: 'CHAPTER_DUPLICATE_SECOND' } }],
    ['the data of its cause', { cause: { data: { code: 'CHAPTER_DUPLICATE_SECOND' } } }],
    ['its data, beside a code that throws when read', hostile({ data: { code: 'CHAPTER_DUPLICATE_SECOND' } })],
  ])('says why from %s', async (_where, error) => {
    serve(() => answer({ draft: [chapter('c1', 'Opening', 0)] }));
    state.handlers[SAVE] = () => Promise.reject(error);
    const { container, render } = mount();
    await render();
    await run(() => type(titleInput(container), 'Edited'));
    await run(() => click(button(container, t.save)));
    expect(container.textContent).toContain(t.errors.CHAPTER_DUPLICATE_SECOND);
  });

  it('reads the chapters again when the cause of the error is a stale draft', async () => {
    serve(() => answer({ draft: [chapter('c1', 'Opening', 0)] }));
    state.handlers[SAVE] = () => Promise.reject({ cause: { data: { code: 'DRAFT_STALE' } } });
    const { container, render } = mount();
    await render();
    const reads = callsOf(GET).length;
    await run(() => type(titleInput(container), 'Edited'));
    await run(() => click(button(container, t.save)));
    expect(callsOf(GET)).toHaveLength(reads + 1);
  });
});

describe('a read that failed', () => {
  it('offers a retry of the chapters, one at a time, and shows the card once it works', async () => {
    serve(() => answer({ published: [chapter('c1', 'Opening', 0)] }));
    const good = state.handlers[GET]!;
    state.handlers[GET] = () => Promise.reject(new Error('down'));
    const { container, render } = mount({ isRecorder: false });
    await render();
    const retry = byId(container, 'load-error-retry');
    const gate = deferred();
    state.handlers[GET] = async (input) => {
      await gate.promise;
      return good(input);
    };
    await run(() => {
      click(retry);
      click(retry);
    });
    expect(callsOf(GET)).toHaveLength(2);
    await run(() => gate.resolve(null));
    expect(byId(container, 'load-error')).toBeNull();
    expect(byId(container, 'chapter-list')?.textContent).toContain('Opening');
  });

  it('offers a retry of the transcript instead of saying there is none', async () => {
    serve(() => answer());
    const good = state.handlers[TRANSCRIPT]!;
    state.handlers[TRANSCRIPT] = () => Promise.reject(new Error('down'));
    const { container, render } = mount();
    await render();
    expect(byId(container, 'load-error')).not.toBeNull();
    expect(container.textContent).not.toContain(t.noTranscript);
    expect(button(container, t.add).disabled).toBe(true);
    state.handlers[TRANSCRIPT] = good;
    await run(() => click(byId(container, 'load-error-retry')));
    expect(byId(container, 'load-error')).toBeNull();
    expect(button(container, t.add).disabled).toBe(false);
  });

  it('shows no line of an earlier read once a transcript refresh fails, and keeps the rows', async () => {
    serve(() => answer({ draft: [chapter('c1', 'Opening', 10)] }), [segment(10, 'Secret line')]);
    const { container, render } = mount();
    await render();
    expect(container.textContent).toContain('Secret line');
    state.handlers[TRANSCRIPT] = () => Promise.reject(new Error('down'));
    await run(() => void state.client.invalidateQueries({ queryKey: [...TRANSCRIPT.split('.'), { meetingId: 'm1' }] }));
    expect(container.textContent).not.toContain('Secret line');
    expect(titleInput(container)?.value).toBe('Opening');
  });

  it('still says there is no transcript when the read worked and has no lines', async () => {
    serve(() => answer(), []);
    const { container, render } = mount();
    await render();
    expect(container.textContent).toContain(t.noTranscript);
  });

  it('keeps what the recorder typed when a refresh fails on its way, and shows nothing old once the server refuses', async () => {
    serve(() => answer({ draft: [chapter('c1', 'Opening', 0)] }));
    const { container, render } = mount();
    await render();
    await run(() => type(titleInput(container), 'Not saved yet'));
    const refresh = () => run(() => void state.client.invalidateQueries({ queryKey: [...GET.split('.'), { meetingId: 'm1' }] }));

    state.handlers[GET] = () => Promise.reject(new Error('down'));
    await refresh();
    expect(byId(container, 'load-error')).not.toBeNull();
    expect(titleInput(container)?.value).toBe('Not saved yet');

    // With data already here a second refetch would cancel and restart the first, so two clicks must be one read.
    const gate = deferred();
    state.handlers[GET] = () => gate.promise;
    const reads = callsOf(GET).length;
    const retry = byId(container, 'load-error-retry');
    await run(() => {
      click(retry);
      click(retry);
    });
    expect(callsOf(GET)).toHaveLength(reads + 1);
    await run(() => gate.reject({ code: 'RATE_LIMITED', status: 429 }));
    expect(byId(container, 'load-error')).not.toBeNull();
    expect(titleInput(container)?.value).toBe('Not saved yet');

    state.handlers[GET] = () => Promise.reject({ code: 'MEETING_NOT_FOUND', status: 404 });
    await refresh();
    expect(byId(container, 'load-error')).not.toBeNull();
    expect(byId(container, 'meeting-chapters')).toBeNull();
  });
});

describe('a refresh that fails after a change', () => {
  it('keeps the saved rows on screen until the chapters are read again', async () => {
    let title = 'Opening';
    serve(() => answer({ draft: [chapter('c1', title, 0)] }));
    const good = state.handlers[GET]!;
    const { container, render } = mount();
    await render();
    await run(() => type(titleInput(container), 'Saved title'));
    state.handlers[GET] = () => Promise.reject(new Error('down'));
    await run(() => click(button(container, t.save)));
    expect(container.textContent).toContain(t.saved);
    expect(titleInput(container)?.value).toBe('Saved title');
    // A save over the old draft version would be refused, so nothing is editable until the read works.
    expect(titleInput(container)?.disabled).toBe(true);
    expect(button(container, t.save).disabled).toBe(true);

    title = 'Title from the server';
    state.handlers[GET] = good;
    await run(() => click(byId(container, 'load-error-retry')));
    expect(titleInput(container)?.value).toBe('Title from the server');
    expect(titleInput(container)?.disabled).toBe(false);
  });

  it('does not keep the titles read before a redaction', async () => {
    let title = 'Secret name';
    serve(() => answer({ published: [chapter('c1', title, 0)] }));
    const good = state.handlers[GET]!;
    const { container, render } = mount({ isRecorder: false });
    await render();
    expect(container.textContent).toContain('Secret name');
    state.handlers[GET] = () => Promise.reject(new Error('down'));
    await run(() => void state.client.invalidateQueries({ queryKey: [...GET.split('.'), { meetingId: 'm1' }] }));
    await render(1);
    expect(byId(container, 'load-error')).not.toBeNull();
    expect(container.textContent).not.toContain('Secret name');

    title = 'Clean title';
    state.handlers[GET] = good;
    await run(() => click(byId(container, 'load-error-retry')));
    expect(byId(container, 'chapter-list')?.textContent).toContain('Clean title');
  });

  it('keeps the rows typed after a redaction whose read worked', async () => {
    serve(() => answer({ draft: [chapter('c1', 'Clean title', 0)] }));
    const { container, render } = mount();
    await render();
    const refresh = () => run(() => void state.client.invalidateQueries({ queryKey: [...GET.split('.'), { meetingId: 'm1' }] }));
    await refresh();
    await render(1);
    await run(() => type(titleInput(container), 'Typed after'));
    state.handlers[GET] = () => Promise.reject(new Error('down'));
    await refresh();
    expect(byId(container, 'load-error')).not.toBeNull();
    expect(titleInput(container)?.value).toBe('Typed after');
  });
});

describe('on a phone', () => {
  it('gives every control of the recorder 44 px', async () => {
    serve(() => answer({ draft: [chapter('c1', 'By Vy', 0, true)] }), undefined, true);
    state.handlers[RUN] = async () => ({ state: 'ready', runId: 'r1', errorCode: null });
    const { container, render } = mount();
    await render();
    const tall = (node: FakeDomNode | null | undefined) => expect(node?.className).toContain('max-md:min-h-11');
    tall(titleInput(container));
    tall(byId(container, 'chapter-row')?.querySelector('select'));
    for (const text of [t.add, t.save, t.confirm, t.vy.start]) tall(button(container, text));
    await run(() => click(button(container, t.vy.start)));
    tall(button(container, t.vy.copy));
  });
});
