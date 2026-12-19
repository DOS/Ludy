// SPDX-License-Identifier: AGPL-3.0-only
// The labels on a meeting's page (#4955): the recorder sees the labels with a remove button, a box to add one and the note on what not to write; a reader sees the labels alone and nothing when there are none;
// a full meeting disables the box; nothing shows when the read failed. Extended with mounted DOM hardening tests (#10187) for synchronous mutation locks, scoped fault-tolerant invalidations, mid-flight typing
// preservation, stale-sequence/Escape/unmount isolation, unique useId() ARIA wiring, and stale payload / cleaned-empty guards.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingLabels as Labels } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

type QueueItem = { value: unknown } | { error: unknown } | { deferred: Deferred<unknown> };

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  calls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  queue: {} as Record<string, QueueItem[]>,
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
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key' || prop === 'queryKey') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.calls.push({ route, input });
            const next = state.queue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            if (route === 'meetings.label.add') {
              return {
                meetingId: String(input.meetingId ?? 'm1'),
                labelId: `lbl-${state.calls.length}`,
                label: String(input.label ?? ''),
                created: true,
              };
            }
            if (route === 'meetings.label.remove') {
              return {
                meetingId: String(input.meetingId ?? 'm1'),
                labelId: String(input.labelId ?? ''),
              };
            }
            return { ok: true };
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingLabels, refreshLabels } = await import('../src/components/meeting-labels.tsx');

const answer = (labels: string[], meetingId = 'm1'): Labels => ({
  meetingId,
  labels: labels.map((label, i) => ({ id: `0190b1c2-0000-7000-8000-00000000000${i}`, label })),
});

const render = (data: Labels | null, isRecorder: boolean, locale: 'en' | 'vi' = 'en', meetingId = 'm1') => {
  const key = ['meetings', 'label', 'list', { meetingId }];
  if (data) state.client.setQueryData(key, data);
  else state.client.removeQueries({ queryKey: key });
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingLabels meetingId={meetingId} isRecorder={isRecorder} />
      </IntlProvider>
    </QueryClientProvider>,
  );
};

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected an input node');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a form node');
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function keyDownNode(
  node: FakeDomNode | null | undefined,
  key: string,
  extra: { isComposing?: boolean; keyCode?: number } = {},
): void {
  if (!node) throw new Error('Expected a node for keydown');
  node.dispatchEvent({
    type: 'keydown',
    key,
    isComposing: extra.isComposing ?? false,
    keyCode: extra.keyCode ?? (key === 'Escape' ? 27 : 0),
    bubbles: true,
    cancelable: true,
  });
}

describe('MeetingLabels', () => {
  const dom = createScopedDomHarness(() => {
    state.client.clear();
    state.calls.length = 0;
    state.queue = {};
  });

  beforeEach(() => {
    state.client.clear();
    state.calls.length = 0;
    state.queue = {};
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
    vi.restoreAllMocks();
  });

  function mount(locale: 'en' | 'vi' = 'en') {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    const renderNode = async (node: ReactNode) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
              {node}
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flush();
      });
    };
    const act$ = async (fn: () => void) => {
      await act(async () => {
        fn();
        await flush();
      });
    };
    const addCalls = () => state.calls.filter((c) => c.route === 'meetings.label.add');
    const removeCalls = () => state.calls.filter((c) => c.route === 'meetings.label.remove');
    return { container, root, render: renderNode, act: act$, addCalls, removeCalls };
  }

  it('shows the recorder the labels, a remove button for each, the box to add one and the note on what not to write', () => {
    const html = render(answer(['Khách Hoa Sen', 'Họp tuần']), true);
    expect(html).toContain('data-testid="meeting-labels"');
    expect(html).toContain('Khách Hoa Sen');
    expect(html).toContain('Họp tuần');
    expect(html).toContain('aria-label="Remove the label Khách Hoa Sen"');
    expect(html).toContain('Add a label');
    expect(html).toContain('Do not put names of people, e-mail addresses or phone numbers');
    // The box is open (the Add button waits for some text).
    expect(html).not.toMatch(/<input[^>]*\sdisabled=""/);
  });

  it('shows a reader the labels alone, with no box and no button', () => {
    const html = render(answer(['Khách Hoa Sen']), false);
    expect(html).toContain('Khách Hoa Sen');
    expect(html).not.toContain('Add a label');
    expect(html).not.toContain('Remove the label');
    expect(html).not.toContain('<input');
  });

  it('shows a reader nothing when the meeting has no label, and the recorder the box with a note that there are none', () => {
    expect(render(answer([]), false)).toBe('');
    const html = render(answer([]), true);
    expect(html).toContain('No labels yet.');
    expect(html).toContain('Add a label');
  });

  it('disables the box of a meeting that has five labels and says why', () => {
    const html = render(answer(['A', 'B', 'C', 'D', 'E']), true);
    expect(html).toContain('This meeting has 5 labels');
    expect(html).toMatch(/<input[^>]*\sdisabled=""/);
  });

  it('shows nothing before an answer and when the read failed', () => {
    expect(render(null, true)).toBe('');
    expect(render(null, false)).toBe('');
  });

  it('is in Vietnamese too, with the label written as plain text', () => {
    const html = render(answer(['<b>Khách</b>']), true, 'vi');
    expect(html).toContain('Nhãn');
    expect(html).toContain('Thêm nhãn');
    expect(html).toContain('Đừng ghi tên người');
    expect(html).toContain('&lt;b&gt;Khách&lt;/b&gt;');
    expect(html).not.toContain('<b>Khách</b>');
  });

  it('refreshes the labels of the meeting and the rows of the meetings list after an add or a remove (#4966)', async () => {
    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    await refreshLabels();
    const keys = invalidate.mock.calls.map(([filters]) => (filters as { queryKey: unknown }).queryKey);
    expect(keys).toEqual([['meetings', 'label'], ['meetings', 'list']]);
    invalidate.mockRestore();
  });

  it('scopes refreshLabels(meetingId) to that meeting, preserves 0-arg fallback, and survives partial invalidation rejection (#10187)', async () => {
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm1' }], answer(['A'], 'm1'));
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm2' }], answer(['B'], 'm2'));
    state.client.setQueryData(['meetings', 'list'], { items: [] });

    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    await refreshLabels('m1');
    const scopedKeys = invalidate.mock.calls.map(([filters]) => (filters as { queryKey: unknown }).queryKey);
    expect(scopedKeys).toEqual([
      ['meetings', 'label', 'list', { meetingId: 'm1' }],
      ['meetings', 'list'],
    ]);
    expect(state.client.getQueryState(['meetings', 'label', 'list', { meetingId: 'm1' }])?.isInvalidated).toBe(true);
    expect(state.client.getQueryState(['meetings', 'label', 'list', { meetingId: 'm2' }])?.isInvalidated).toBe(false);
    expect(state.client.getQueryState(['meetings', 'list'])?.isInvalidated).toBe(true);
    invalidate.mockClear();

    // Whitespace-only meetingId falls back to broad label key safely.
    await refreshLabels('   ');
    expect(invalidate.mock.calls.map(([filters]) => (filters as { queryKey: unknown }).queryKey)).toEqual([
      ['meetings', 'label'],
      ['meetings', 'list'],
    ]);
    invalidate.mockClear();

    // When the first invalidation rejects, the second still runs and refreshLabels resolves cleanly.
    invalidate
      .mockRejectedValueOnce(new Error('label refetch failed'))
      .mockResolvedValueOnce(undefined);
    await expect(refreshLabels('m1')).resolves.toBeUndefined();
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate.mock.calls.map(([filters]) => (filters as { queryKey: unknown }).queryKey)).toEqual([
      ['meetings', 'label', 'list', { meetingId: 'm1' }],
      ['meetings', 'list'],
    ]);
    invalidate.mockClear();

    // When the second invalidation rejects, refreshLabels still resolves cleanly.
    invalidate
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('list refetch failed'));
    await expect(refreshLabels('m1')).resolves.toBeUndefined();
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it('blocks rapid double-clicks on remove, duplicate form submits, and overlapping preset/remove mutations while busy (#10187)', async () => {
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm1' }], answer(['Alpha', 'Beta'], 'm1'));
    const m = mount('en');
    await m.render(<MeetingLabels meetingId="m1" isRecorder />);

    const removeAlpha = () => m.container.querySelector('[aria-label="Remove the label Alpha"]');
    const removeBeta = () => m.container.querySelector('[aria-label="Remove the label Beta"]');
    const input = () => m.container.querySelector('form')?.querySelector('input');
    const form = () => m.container.querySelector('form');
    const submitBtn = () => m.container.querySelector('button[type="submit"]');
    const presetBtns = () => m.container.querySelectorAll('[data-testid="meeting-label-preset"]');

    // Type valid text so submit button is enabled prior to triggering a remove.
    await m.act(() => setInputValue(input(), 'Gamma'));
    expect(submitBtn()?.disabled).toBe(false);
    expect(removeAlpha()?.disabled).toBe(false);
    expect(presetBtns()[0]?.disabled).toBe(false);

    // Same-frame rapid double-click on remove + overlapping preset click + form submit -> ONLY 1 remove RPC fires.
    const pendingRemove = deferred();
    state.queue['meetings.label.remove'] = [{ deferred: pendingRemove }];
    await m.act(() => {
      clickNode(removeAlpha());
      clickNode(removeAlpha());
      clickNode(removeBeta());
      clickNode(presetBtns()[0]);
      submitForm(form());
    });
    expect(m.removeCalls()).toHaveLength(1);
    expect(m.addCalls()).toHaveLength(0);
    expect(m.removeCalls()[0]?.input).toEqual({
      meetingId: 'm1',
      labelId: '0190b1c2-0000-7000-8000-000000000000',
    });

    // While remove is pending, every remove button, submit button, and quick-preset button is disabled.
    expect(removeAlpha()?.disabled).toBe(true);
    expect(removeBeta()?.disabled).toBe(true);
    expect(submitBtn()?.disabled).toBe(true);
    for (const preset of presetBtns()) {
      expect(preset.disabled).toBe(true);
    }

    await act(async () => {
      pendingRemove.resolve({ meetingId: 'm1', labelId: '0190b1c2-0000-7000-8000-000000000000' });
      await flush();
    });
    expect(m.container.querySelector('[data-testid="meeting-labels-status"]')?.textContent).toBe(
      en.meetings.labels.workbench.removedStatus.replace('{label}', 'Alpha'),
    );
    expect(removeAlpha()?.disabled).toBe(false);
    expect(submitBtn()?.disabled).toBe(false);

    // Same-frame double form submit + overlapping remove/preset -> ONLY 1 add RPC fires.
    const pendingFormAdd = deferred();
    state.queue['meetings.label.add'] = [{ deferred: pendingFormAdd }];
    await m.act(() => {
      submitForm(form());
      submitForm(form());
      clickNode(removeBeta());
      clickNode(presetBtns()[0]);
    });
    expect(m.addCalls()).toHaveLength(1);
    expect(m.removeCalls()).toHaveLength(1);
    expect(m.addCalls()[0]?.input).toEqual({ meetingId: 'm1', label: 'Gamma' });
    expect(removeAlpha()?.disabled).toBe(true);
    expect(submitBtn()?.disabled).toBe(true);
    for (const preset of presetBtns()) {
      expect(preset.disabled).toBe(true);
    }

    await act(async () => {
      pendingFormAdd.resolve({ meetingId: 'm1', labelId: 'lbl-gamma', label: 'Gamma', created: true });
      await flush();
    });
    expect(input()?.value).toBe('');

    // Same-frame double preset click + overlapping remove -> ONLY 1 additional add RPC fires (2 total).
    const pendingPreset = deferred();
    state.queue['meetings.label.add'] = [{ deferred: pendingPreset }];
    await m.act(() => {
      clickNode(presetBtns()[0]);
      clickNode(presetBtns()[1]);
      clickNode(removeAlpha());
    });
    expect(m.addCalls()).toHaveLength(2);
    expect(m.removeCalls()).toHaveLength(1);
    await act(async () => {
      pendingPreset.resolve({ meetingId: 'm1', labelId: 'lbl-preset', label: 'Weekly sync', created: true });
      await flush();
    });
  });

  it('preserves mid-flight typing on add success, isolates stale sequence errors after Escape/edit, and handles unmount cleanly (#10187)', async () => {
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm1' }], answer(['Alpha'], 'm1'));
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm2' }], answer(['Other'], 'm2'));
    const m = mount('en');
    await m.render(<MeetingLabels meetingId="m1" isRecorder />);

    const input = () => m.container.querySelector('form')?.querySelector('input');
    const form = () => m.container.querySelector('form');
    const status = () => m.container.querySelector('[data-testid="meeting-labels-status"]');

    // 1) User submits "  Khách A  ", then immediately types "Khách B" while add is pending.
    const pendingFirst = deferred();
    state.queue['meetings.label.add'] = [{ deferred: pendingFirst }];
    await m.act(() => setInputValue(input(), '  Khách A  '));
    await m.act(() => submitForm(form()));
    expect(m.addCalls()).toHaveLength(1);
    expect(m.addCalls()[0]?.input).toEqual({ meetingId: 'm1', label: 'Khách A' });

    await m.act(() => setInputValue(input(), 'Khách B'));
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    await act(async () => {
      pendingFirst.resolve({ meetingId: 'm1', labelId: 'lbl-a', label: 'Khách A', created: true });
      await flush();
    });

    // Mid-flight input "Khách B" is preserved, stale status is not written, scoped invalidation ran, and lock released!
    expect(input()?.value).toBe('Khách B');
    expect(status()?.textContent).toBe('');
    expect(invalidateSpy.mock.calls.map(([f]) => (f as { queryKey: unknown }).queryKey)).toEqual([
      ['meetings', 'label', 'list', { meetingId: 'm1' }],
      ['meetings', 'list'],
    ]);
    expect(state.client.getQueryState(['meetings', 'label', 'list', { meetingId: 'm2' }])?.isInvalidated).toBe(false);
    invalidateSpy.mockClear();

    // Lock was cleanly released in onSettled even though mutationSeqRef bumped on typing: submitting "Khách B" works!
    await m.act(() => submitForm(form()));
    expect(m.addCalls()).toHaveLength(2);
    expect(m.addCalls()[1]?.input).toEqual({ meetingId: 'm1', label: 'Khách B' });
    expect(input()?.value).toBe('');
    expect(status()?.textContent).toBe(en.meetings.labels.workbench.addedStatus.replace('{label}', 'Khách B'));

    // 2) Escape clears text, error, and statusMessage when not composing, and ignores Escape while IME is composing.
    await m.act(() => setInputValue(input(), 'Draft label'));
    const pendingFail = deferred();
    state.queue['meetings.label.add'] = [{ deferred: pendingFail }];
    await m.act(() => submitForm(form()));
    expect(m.addCalls()).toHaveLength(3);

    // IME-composing Escape must not clear text or bump sequence.
    await m.act(() => keyDownNode(input(), 'Escape', { isComposing: true }));
    expect(input()?.value).toBe('Draft label');
    await m.act(() => keyDownNode(input(), 'Escape', { keyCode: 229 }));
    expect(input()?.value).toBe('Draft label');

    // Real Escape clears text, bumps sequence, and discards the subsequent rejection from pendingFail.
    await m.act(() => keyDownNode(input(), 'Escape', { isComposing: false }));
    expect(input()?.value).toBe('');
    expect(status()?.textContent).toBe('');
    await act(async () => {
      pendingFail.reject(new Error('stale server error'));
      await flush();
    });
    expect(m.container.textContent).not.toContain('stale server error');

    // After statusMessage is shown from a preset add, Escape on non-empty input clears both text and statusMessage.
    await m.act(() => setInputValue(input(), 'Keep me'));
    await m.act(() => clickNode(m.container.querySelector('[data-testid="meeting-label-preset"]')));
    expect(status()?.textContent).toContain('Added label');
    expect(input()?.value).toBe('Keep me');
    await m.act(() => keyDownNode(input(), 'Escape', { isComposing: false }));
    expect(input()?.value).toBe('');
    expect(status()?.textContent).toBe('');

    // 3) Unmounting mid-flight discards UI updates safely while still invalidating only targetMeetingId.
    const pendingUnmount = deferred();
    state.queue['meetings.label.add'] = [{ deferred: pendingUnmount }];
    await m.act(() => setInputValue(input(), 'Before unmount'));
    await m.act(() => submitForm(form()));
    await act(async () => m.root.unmount());

    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm2' }], answer(['Other'], 'm2'));
    invalidateSpy.mockClear();
    await act(async () => {
      pendingUnmount.resolve({ meetingId: 'm1', labelId: 'lbl-u', label: 'Before unmount', created: true });
      await flush();
    });
    expect(invalidateSpy.mock.calls.map(([f]) => (f as { queryKey: unknown }).queryKey)).toEqual([
      ['meetings', 'label', 'list', { meetingId: 'm1' }],
      ['meetings', 'list'],
    ]);
    expect(state.client.getQueryState(['meetings', 'label', 'list', { meetingId: 'm2' }])?.isInvalidated).toBe(false);
  });

  it('wires strictly unique useId()-based htmlFor, id, and aria-describedby attributes when two MeetingLabels mount for the same meetingId (#10187)', async () => {
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm1' }], answer(['Alpha'], 'm1'));
    const m = mount('en');
    await m.render(
      <div>
        <MeetingLabels meetingId="m1" isRecorder />
        <MeetingLabels meetingId="m1" isRecorder />
      </div>,
    );

    const sections = m.container.querySelectorAll('[data-testid="meeting-labels"]');
    expect(sections).toHaveLength(2);

    // Trigger duplicate validation error on both instances so each renders hint + error elements.
    for (const section of sections) {
      const input = section.querySelector('input');
      await m.act(() => setInputValue(input, 'alpha'));
    }

    const allIds = m.container
      .querySelectorAll('[id]')
      .map((el) => el.getAttribute('id'))
      .filter((id): id is string => Boolean(id));
    expect(allIds.length).toBeGreaterThanOrEqual(6);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(allIds).not.toContain('meeting-label-m1');
    expect(allIds).not.toContain('meeting-label-hint-m1');
    expect(allIds).not.toContain('meeting-label-error-m1');

    for (const section of sections) {
      const label = section.querySelector('label');
      const input = section.querySelector('input');
      const forId = label?.getAttribute('for');
      const inputId = input?.getAttribute('id');
      expect(forId).toBeTruthy();
      expect(inputId).toBe(forId);
      expect(inputId?.endsWith('-input')).toBe(true);

      const describedBy = (input?.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      expect(describedBy).toHaveLength(2);
      const [hintId, errorId] = describedBy;
      expect(hintId?.endsWith('-hint')).toBe(true);
      expect(errorId?.endsWith('-error')).toBe(true);
      expect(section.querySelector(`[id="${hintId}"]`)?.textContent).toContain('Do not put names of people');
      expect(section.querySelector(`[id="${errorId}"]`)?.textContent).toContain(en.meetings.labels.workbench.duplicate);
    }
  });

  it('drops mismatched list.data.meetingId payloads and rejects cleaned-empty or control-only input (#10187)', async () => {
    // Mismatched meetingId in cached query data must render nothing.
    expect(render(answer(['Leaked label'], 'm-other'), true, 'en', 'm1')).toBe('');

    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm1' }], answer(['Leaked label'], 'm-other'));
    const m = mount('en');
    await m.render(<MeetingLabels meetingId="m1" isRecorder />);
    expect(m.container.querySelector('[data-testid="meeting-labels"]')).toBeNull();
    expect(m.container.textContent).not.toContain('Leaked label');

    // Valid meetingId payload renders normally; whitespace/NBSP-only and control-only input cannot submit.
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: 'm1' }], answer([], 'm1'));
    await m.render(<MeetingLabels meetingId="m1" isRecorder />);
    const input = () => m.container.querySelector('form')?.querySelector('input');
    const form = () => m.container.querySelector('form');
    const submitBtn = () => m.container.querySelector('button[type="submit"]');

    await m.act(() => setInputValue(input(), '   \t\u00a0  '));
    expect(submitBtn()?.disabled).toBe(true);
    await m.act(() => submitForm(form()));
    expect(m.addCalls()).toHaveLength(0);

    await m.act(() => setInputValue(input(), '\u200b'));
    expect(submitBtn()?.disabled).toBe(true);
    expect(input()?.getAttribute('aria-invalid')).toBe('true');
    expect(m.container.textContent).toContain(en.meetings.labels.problem.control);
    await m.act(() => submitForm(form()));
    expect(m.addCalls()).toHaveLength(0);
  });
});
