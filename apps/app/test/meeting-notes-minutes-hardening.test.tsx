// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM regressions for the notes-minutes panel hardening (#10467): keyed meeting isolation, synchronous write/apply locks,
// success-only scoped invalidations, a status read that does not refetch on window focus, serialized copy, and ARIA bindings.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotesMinutesAnswer, NotesMinutesStatus } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000010467';
const MEETING_2 = '00000000-0000-4000-8000-000000010468';
const RUN_1 = '10000000-0000-4000-8000-000000010467';

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  calls: [] as Array<{ route: string; input: unknown }>,
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  copyCalls: [] as string[],
  copyImpl: null as ((text: string) => Promise<boolean>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = opts?.input ? [...path, opts.input] : path;
            return { queryKey: key, queryFn: async () => state.client.getQueryData(key) ?? null };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: Record<string, unknown> }) => (opts?.input ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return (input: unknown) => {
            const route = path.join('.');
            state.calls.push({ route, input });
            const handler = state.handlers.get(route);
            return handler ? handler(input) : Promise.resolve(null);
          };
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: (e: unknown) => String((e as { code?: string })?.code ?? e) };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    number: (n: number) => String(n),
    aiAmount: (v: string) => `$${v}`,
  }),
}));

vi.mock('../src/lib/meeting-notes-focus-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-notes-focus-workbench.ts')>();
  return {
    ...actual,
    copyWorkbenchText: (text: string) => {
      state.copyCalls.push(text);
      return state.copyImpl ? state.copyImpl(text) : Promise.resolve(true);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingNotesMinutes } = await import('../src/components/meeting-notes-minutes.tsx');

const readyStatus = (meetingId: string): NotesMinutesStatus => ({
  meetingId,
  available: true,
  reason: null,
  estimate: { inputTokens: 1000, outputTokens: 500, cost: null },
});

const drafted = (runId: string, summary = 'Chot ngan sach quy 4.'): NotesMinutesAnswer => ({
  state: 'drafted',
  runId,
  errorCode: null,
  summary,
  decisions: [{ text: 'Duyet goi.', noteLine: 1 }],
  items: [],
  dropped: 0,
});

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

const callsTo = (route: string) => state.calls.filter((c) => c.route === route);

describe('MeetingNotesMinutes hardening, mounted (#10467)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.calls.length = 0;
    state.handlers.clear();
    state.copyCalls.length = 0;
    state.copyImpl = null;
  });

  beforeEach(() => {
    vi.useRealTimers();
    for (const id of [MEETING_1, MEETING_2]) {
      state.client.setQueryData(['meetings', 'notesMinutes', 'status', { meetingId: id }], readyStatus(id));
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  function mount() {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async (node: ReactNode) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  const q = (container: FakeDomNode, testId: string) => container.querySelector(`[data-testid="${testId}"]`);

  it('reads the status once: no refetch on window focus', async () => {
    const { render } = mount();
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);
    const query = state.client.getQueryCache().find({ queryKey: ['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }] });
    if (query === undefined) throw new Error('Expected the status query in the cache');
    expect((query.options as { refetchOnWindowFocus?: unknown }).refetchOnWindowFocus).toBe(false);
  });

  it('a same-tick double click starts one metered write, and the run invalidates only its meeting status', async () => {
    const pending = deferred<NotesMinutesAnswer>();
    state.handlers.set('meetings.notesMinutes.write', () => pending.promise);
    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    const { container, render } = mount();
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);
    const run = q(container, 'notes-minutes-run');
    await act(async () => {
      clickNode(run);
      clickNode(run);
    });
    expect(callsTo('meetings.notesMinutes.write')).toHaveLength(1);
    await act(async () => {
      pending.resolve(drafted(RUN_1));
      await flush();
    });
    expect(q(container, 'notes-minutes-preview')).not.toBeNull();
    const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey));
    expect(keys).toContain(JSON.stringify(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }]));
    expect(keys.some((k) => k.includes(MEETING_2))).toBe(false);
  });

  it('switching meetings mid-run drops the stale answer, M1 -> M2 -> M1 included', async () => {
    const pending = deferred<NotesMinutesAnswer>();
    state.handlers.set('meetings.notesMinutes.write', () => pending.promise);
    const { container, render } = mount();
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);
    await act(async () => {
      clickNode(q(container, 'notes-minutes-run'));
    });
    await render(<MeetingNotesMinutes meetingId={MEETING_2} />);
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);
    await act(async () => {
      pending.resolve(drafted(RUN_1, 'Stale answer'));
      await flush();
    });
    expect(q(container, 'notes-minutes-preview')).toBeNull();
    expect(container.textContent).not.toContain('Stale answer');
  });

  it('a refused apply locks once, skips results and redaction invalidation, links the warning, and Clear drops the draft does not invalidate results or redaction reads', async () => {
    state.handlers.set('meetings.notesMinutes.write', async () => drafted(RUN_1));
    const applyPending = deferred<unknown>();
    state.handlers.set('meetings.notesMinutes.apply', () => applyPending.promise);
    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    const { container, render } = mount();
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);
    await act(async () => {
      clickNode(q(container, 'notes-minutes-run'));
      await flush();
    });
    expect(q(container, 'notes-minutes-preview')).not.toBeNull();

    const applyButton = q(container, 'notes-minutes-apply');
    await act(async () => {
      clickNode(applyButton);
      clickNode(applyButton);
    });
    expect(callsTo('meetings.notesMinutes.apply')).toHaveLength(1);
    invalidate.mockClear();
    await act(async () => {
      applyPending.reject(Object.assign(new Error('exists'), { code: 'DRAFT_EXISTS', data: { draftVersion: 'v1' } }));
      await flush();
    });
    const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey));
    expect(keys.some((k) => k.startsWith('["meetings","results"'))).toBe(false);
    expect(keys.some((k) => k.includes('redactCandidates'))).toBe(false);

    // The replace warning is linked to the replace button.
    const warning = q(container, 'notes-minutes-replace-warning');
    expect(warning).not.toBeNull();
    const warningId = warning?.getAttribute('id');
    expect(warningId).toBeTruthy();
    expect(q(container, 'notes-minutes-apply')?.getAttribute('aria-describedby')).toBe(warningId);

    await act(async () => {
      clickNode(q(container, 'notes-minutes-clear'));
      await flush();
    });
    expect(q(container, 'notes-minutes-preview')).toBeNull();
  });

  it('a successful apply invalidates the active meeting reads only', async () => {
    state.handlers.set('meetings.notesMinutes.write', async () => drafted(RUN_1));
    state.handlers.set('meetings.notesMinutes.apply', async () => ({ meetingId: MEETING_1 }));
    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    const { container, render } = mount();
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);
    await act(async () => {
      clickNode(q(container, 'notes-minutes-run'));
      await flush();
    });
    invalidate.mockClear();
    await act(async () => {
      clickNode(q(container, 'notes-minutes-apply'));
      await flush();
    });
    const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey));
    expect(keys).toContain(JSON.stringify(['meetings', 'results', { meetingId: MEETING_1 }]));
    expect(keys).toContain(JSON.stringify(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }]));
    expect(keys).toContain(JSON.stringify(['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }]));
    expect(keys).not.toContain(JSON.stringify(['meetings', 'results']));
  });

  it('keeps the delivered draft when the run spent the last of the budget, and drops it when the panel is otherwise unavailable', async () => {
    state.handlers.set('meetings.notesMinutes.write', async () => drafted(RUN_1));
    const { container, render } = mount();
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);
    await act(async () => {
      clickNode(q(container, 'notes-minutes-run'));
      await flush();
    });
    const key = ['meetings', 'notesMinutes', 'status', { meetingId: MEETING_1 }];
    await act(async () => {
      state.client.setQueryData(key, { meetingId: MEETING_1, available: false, reason: 'budget', estimate: null } satisfies NotesMinutesStatus);
      await flush();
    });
    expect(q(container, 'notes-minutes-preview')).not.toBeNull();
    await act(async () => {
      state.client.setQueryData(key, { meetingId: MEETING_1, available: false, reason: 'redacted', estimate: null } satisfies NotesMinutesStatus);
      await flush();
    });
    expect(q(container, 'notes-minutes-preview')).toBeNull();
  });

  it('serializes clipboard writes and labels the card and run button', async () => {
    state.handlers.set('meetings.notesMinutes.write', async () => drafted(RUN_1));
    const copy = deferred<boolean>();
    state.copyImpl = () => copy.promise;
    const { container, render } = mount();
    await render(<MeetingNotesMinutes meetingId={MEETING_1} />);

    const card = q(container, 'meeting-notes-minutes');
    const labelledBy = card?.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(container.querySelector('[role="heading"]')?.getAttribute('id')).toBe(labelledBy);
    const estimateId = q(container, 'notes-minutes-estimate')?.getAttribute('id');
    expect(estimateId).toBeTruthy();
    expect(q(container, 'notes-minutes-run')?.getAttribute('aria-describedby')).toBe(estimateId);

    await act(async () => {
      clickNode(q(container, 'notes-minutes-run'));
      await flush();
    });
    const copyButton = q(container, 'notes-minutes-copy');
    await act(async () => {
      clickNode(copyButton);
      clickNode(copyButton);
    });
    expect(state.copyCalls).toHaveLength(1);
    await act(async () => {
      copy.resolve(true);
      await flush();
    });
    expect(q(container, 'notes-minutes-copy-status')?.textContent).not.toBe('');
  });
});
