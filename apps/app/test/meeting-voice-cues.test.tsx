// SPDX-License-Identifier: AGPL-3.0-only
// Cues spoken to Vy on a meeting's page (#4807): the card with the recorder's click shows only to the recorder and only when the meeting has a transcript, what a click did is said in words (items added,
// then what was left out and why), an item drafted from a cue carries the "Nói với Vy" badge, and everything has Vietnamese and English words. Rendered on the server from the query cache, with no network,
// plus mounted regression coverage for cross-meeting/cross-org isolation, submit locks, scoped invalidation, and accessibility (#11209).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingResults, Transcript, VoiceCueDrafted } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function opKey(path: string[], opts?: { input?: unknown }): unknown[] {
  return opts?.input !== undefined ? [...path, opts.input] : path;
}

const mockApi = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  draftCalls: [] as Array<{ meetingId: string }>,
  draftHandler: null as ((input: { meetingId: string }) => Promise<VoiceCueDrafted>) | null,
  orgData: { orgId: 'org-1', slug: 'org-a', role: 'owner' } as { orgId?: string; id?: string; slug?: string; role: string },
  orgGetHandler: null as (() => Promise<{ orgId?: string; id?: string; slug?: string; role: string }>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockApi.client = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opKey(path, opts),
            queryFn: async () => {
              const key = path.join('.');
              if (key === 'org.get') {
                if (mockApi.orgGetHandler) return mockApi.orgGetHandler();
                return mockApi.orgData;
              }
              return Promise.reject(new Error('not fetched'));
            },
          });
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const key = path.join('.');
            if (key === 'meetings.voiceCue.draft') {
              const payload = input as { meetingId: string };
              mockApi.draftCalls.push(payload);
              if (mockApi.draftHandler) return mockApi.draftHandler(payload);
              return { meetingId: payload.meetingId, found: 0, created: 0, duplicate: 0, empty: 0, full: 0 };
            }
            return {};
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => opKey(path, opts);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockApi.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingVoiceCues, useVoiceCueSummary } = await import('../src/components/meeting-voice-cues.tsx');
const { MeetingResults: Results } = await import('../src/components/meeting-results.tsx');

const segment = { id: 's1', startSeconds: 12, endSeconds: 20, speakerLabel: 'Lan', text: 'Vy ơi, ghi lại gửi báo giá', stage: 'draft' as const, corrected: false, source: 'ludy' as const };
const transcript = (segments: Transcript['segments'], meetingId = 'm1'): Transcript => ({
  meetingId,
  isRecorder: true,
  stage: segments.length === 0 ? 'none' : 'draft',
  segments,
});

const transcriptKey = (meetingId: string) => ['meetings', 'transcript', 'get', { meetingId }];
const resultsKey = (meetingId: string) => ['meetings', 'results', 'get', { meetingId }];

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'en') =>
  renderToStaticMarkup(
    <QueryClientProvider client={mockApi.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const textOf = (html: string): string => {
  let out = '';
  let inTag = false;
  for (const ch of html) {
    if (ch === '<') inTag = true;
    else if (ch === '>') inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
};

function resetMockApi() {
  setCurrentOrg(null);
  mockApi.client.clear();
  mockApi.draftCalls.length = 0;
  mockApi.draftHandler = null;
  mockApi.orgData = { orgId: 'org-1', slug: 'org-a', role: 'owner' };
  mockApi.orgGetHandler = null;
  vi.restoreAllMocks();
}

beforeEach(() => resetMockApi());

describe('the card', () => {
  it('shows with a transcript, says what it does and that no AI is used, and sets a11y button attributes', () => {
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([segment]));
    const html = wrap(<MeetingVoiceCues meetingId="m1" />);
    expect(html).toContain('data-testid="voice-cues"');
    expect(html).toContain('data-testid="voice-cues-find"');
    expect(html).toContain('type="button"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('aria-busy="false"');
    expect(textOf(html)).toContain(en.meetings.results.voiceCues.find);
    expect(textOf(html)).toContain('no AI');
  });

  it('is not there before the transcript is read, without a transcript, or when reading it failed', () => {
    expect(wrap(<MeetingVoiceCues meetingId="m1" />)).toBe('');
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([]));
    expect(wrap(<MeetingVoiceCues meetingId="m1" />)).toBe('');
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([segment]));
    mockApi.client.getQueryCache().find({ queryKey: transcriptKey('m1') })?.setState({ status: 'error', error: new Error('MEETING_NOT_FOUND'), fetchStatus: 'idle' });
    expect(wrap(<MeetingVoiceCues meetingId="m1" />)).toBe('');
  });

  it('has Vietnamese words, with the same keys as English', () => {
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([segment]));
    const html = wrap(<MeetingVoiceCues meetingId="m1" />, 'vi');
    expect(textOf(html)).toContain(viMessages.meetings.results.voiceCues.find);
    expect(Object.keys(viMessages.meetings.results.voiceCues).sort()).toEqual(Object.keys(en.meetings.results.voiceCues).sort());
    expect(viMessages.meetings.results.flagAskedAloud).toBeTruthy();
    expect(en.meetings.results.flagAskedAloud).toBeTruthy();
  });
});

describe('what a click did, in words', () => {
  const said = (r: Partial<VoiceCueDrafted>, locale: 'en' | 'vi' = 'en') => {
    function Probe() {
      return <>{useVoiceCueSummary()({ meetingId: 'm1', found: 0, created: 0, duplicate: 0, empty: 0, full: 0, ...r })}</>;
    }
    return textOf(wrap(<Probe />, locale));
  };

  it('says there is no cue when the transcript has none', () => {
    expect(said({})).toBe(en.meetings.results.voiceCues.none);
  });

  it('counts the items added, then what was left out and why', () => {
    expect(said({ found: 1, created: 1 })).toBe('1 draft item added from the cues.');
    expect(said({ found: 5, created: 3, duplicate: 1, empty: 1 })).toBe('3 draft items added from the cues. Left out: 1 cue already had an item, 1 cue with nothing to write down.');
    expect(said({ found: 2, duplicate: 2 })).toBe('No new draft items. Left out: 2 cues already had an item.');
    expect(said({ found: 4, created: 1, full: 3 })).toBe('1 draft item added from the cues. Left out: 3 cues because the meeting has all the items it may hold.');
    expect(said({ found: 2, created: 2 }, 'vi')).toBe('Đã thêm 2 việc nháp từ lệnh đã nói.');
  });

  it('clamps non-finite, negative, and fractional counts without rendering NaN or Infinity (#11209)', () => {
    expect(said({ found: Number.NaN, created: 3 })).toBe(en.meetings.results.voiceCues.none);
    expect(said({ found: -2, created: 1 })).toBe(en.meetings.results.voiceCues.none);
    expect(said({ found: Number.POSITIVE_INFINITY, created: 1 })).toBe(en.meetings.results.voiceCues.none);
    const out = said({
      found: 4,
      created: -5,
      duplicate: Number.NaN,
      empty: Number.NEGATIVE_INFINITY,
      full: 2.9,
    });
    expect(out).toBe('No new draft items. Left out: 2 cues because the meeting has all the items it may hold.');
    expect(out).not.toContain('NaN');
    expect(out).not.toContain('Infinity');
  });
});

describe('an item drafted from a cue', () => {
  const results = (flags: Array<'contact_in_title' | 'asked_aloud'>): MeetingResults => ({
    meetingId: 'm1',
    transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '',
    isRecorder: true,
    draft: null,
    published: null,
    items: [{ id: 'i1', stage: 'draft', status: 'suggested', title: 'Gửi báo giá', who: 'anh Nam', whoUserId: null, when: 'thứ Sáu', whenDate: '2026-11-27', transcriptSeconds: 12, flags, tainted: true, taskId: null, positions: [], clean: false, suggestion: null }],
  });
  const render = (flags: Array<'contact_in_title' | 'asked_aloud'>) => {
    mockApi.client.setQueryData(resultsKey('m1'), results(flags));
    return wrap(
      <Results meetingId="m1" slug="acme" visibility="attendees" readers={[]} template="general" minutesTemplate={null} title="Họp" minutesLink={null} />,
    );
  };

  it('carries the badge, the second it was said and the taint badge of any Vy item', () => {
    const text = textOf(render(['asked_aloud']));
    expect(text).toContain(en.meetings.results.flagAskedAloud);
    expect(text).toContain('0:12');
    expect(text).toContain(en.meetings.results.fromVy);
  });

  it('has no such badge on an ordinary item', () => {
    expect(textOf(render([]))).not.toContain(en.meetings.results.flagAskedAloud);
  });
});

describe('MeetingVoiceCues hardening (#11209)', () => {
  const domHarness = createScopedDomHarness(resetMockApi);

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  const flushAsync = () =>
    act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

  function clickNode(node: FakeDomNode | null | undefined): void {
    if (!node) throw new Error('Expected DOM node to click');
    node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  }

  function createMountedRoot() {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (node: ReactNode) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={mockApi.client}>
              <IntlProvider locale="en" messages={catalog('en')}>
                {node}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
        await flushAsync();
      },
    };
  }

  it('guards rapid double-clicks with a synchronous lock, sets aria-busy and aria-live, and scopes cache invalidation to the mutated meetingId', async () => {
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([segment], 'm1'));
    mockApi.client.setQueryData(resultsKey('m1'), { meetingId: 'm1' });
    mockApi.client.setQueryData(resultsKey('m2'), { meetingId: 'm2' });

    const deferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = () => deferred.promise;
    const invalidateSpy = vi.spyOn(mockApi.client, 'invalidateQueries');

    const { container, render } = createMountedRoot();
    await render(<MeetingVoiceCues meetingId="m1" orgSlug="org-a" />);

    const findBtn = container.querySelector('[data-testid="voice-cues-find"]')!;
    expect(findBtn.getAttribute('type')).toBe('button');
    expect(findBtn.getAttribute('class')).toContain('max-md:min-h-11');
    expect(findBtn.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      clickNode(findBtn);
      clickNode(findBtn);
    });

    expect(mockApi.draftCalls).toEqual([{ meetingId: 'm1' }]);
    const pendingBtn = container.querySelector('[data-testid="voice-cues-find"]')!;
    expect(pendingBtn.disabled).toBe(true);
    expect(pendingBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      deferred.resolve({ meetingId: 'm1', found: 2, created: 1, duplicate: 1, empty: 0, full: 0 });
    });
    await flushAsync();

    const status = container.querySelector('[data-testid="voice-cues-done"]');
    expect(status).not.toBeNull();
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.getAttribute('aria-atomic')).toBe('true');
    expect(status?.textContent).toContain('1 draft item added from the cues.');

    const settledBtn = container.querySelector('[data-testid="voice-cues-find"]')!;
    expect(settledBtn.disabled).toBe(false);
    expect(settledBtn.getAttribute('aria-busy')).toBe('false');

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: resultsKey('m1') });
    expect(mockApi.client.getQueryState(resultsKey('m1'))?.isInvalidated).toBe(true);
    expect(mockApi.client.getQueryState(resultsKey('m2'))?.isInvalidated).toBe(false);
  });

  it('clears previous results and errors and drops stale in-flight completions when meetingId switches', async () => {
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([segment], 'm1'));
    mockApi.client.setQueryData(transcriptKey('m2'), transcript([segment], 'm2'));
    mockApi.client.setQueryData(resultsKey('m1'), { meetingId: 'm1' });
    mockApi.client.setQueryData(resultsKey('m2'), { meetingId: 'm2' });

    const m1Deferred = createDeferred<VoiceCueDrafted>();
    const m2Deferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = ({ meetingId }) => (meetingId === 'm1' ? m1Deferred.promise : m2Deferred.promise);
    const invalidateSpy = vi.spyOn(mockApi.client, 'invalidateQueries');

    const { container, render } = createMountedRoot();
    await render(<MeetingVoiceCues meetingId="m1" orgSlug="org-a" />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="voice-cues-find"]'));
    });
    expect(mockApi.draftCalls).toEqual([{ meetingId: 'm1' }]);

    // Switch to m2 before m1 settles: m2 must not be locked and can start its own request.
    await render(<MeetingVoiceCues meetingId="m2" orgSlug="org-a" />);
    expect(container.querySelector('[data-testid="voice-cues-done"]')).toBeNull();
    expect(container.querySelector('[data-testid="voice-cues-find"]')?.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="voice-cues-find"]'));
    });
    expect(mockApi.draftCalls).toEqual([{ meetingId: 'm1' }, { meetingId: 'm2' }]);

    // Stale m1 completion resolves while m2 is active in the same org: UI stays untouched, and only m1's READ_ONCE results cache invalidates.
    await act(async () => {
      m1Deferred.resolve({ meetingId: 'm1', found: 3, created: 3, duplicate: 0, empty: 0, full: 0 });
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="voice-cues-done"]')).toBeNull();
    expect(container.querySelector('[data-testid="voice-cues-find"]')?.getAttribute('aria-busy')).toBe('true');
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: resultsKey('m1') });
    expect(mockApi.client.getQueryState(resultsKey('m1'))?.isInvalidated).toBe(true);
    expect(mockApi.client.getQueryState(resultsKey('m2'))?.isInvalidated).toBe(false);

    // Active m2 completion resolves: renders on m2 and invalidates m2.
    await act(async () => {
      m2Deferred.resolve({ meetingId: 'm2', found: 1, created: 1, duplicate: 0, empty: 0, full: 0 });
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="voice-cues-done"]')?.textContent).toContain('1 draft item added from the cues.');
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    expect(invalidateSpy).toHaveBeenLastCalledWith({ queryKey: resultsKey('m2') });

    // Trigger a visible error on m2, verify it renders, then switch back to m1 and confirm it clears.
    const activeErrDeferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = () => activeErrDeferred.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="voice-cues-find"]'));
    });
    await act(async () => {
      activeErrDeferred.reject(new Error('VOICE_CUE_ACTIVE_ERROR'));
    });
    await flushAsync();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('VOICE_CUE_ACTIVE_ERROR');

    // Start another failing request on m2, then switch to m1 before it rejects: both the active error and the stale rejection are cleared/dropped.
    const m2ErrDeferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = () => m2ErrDeferred.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="voice-cues-find"]'));
    });
    await render(<MeetingVoiceCues meetingId="m1" orgSlug="org-a" />);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      m2ErrDeferred.reject(new Error('VOICE_CUE_FAILED'));
    });
    await flushAsync();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="voice-cues-done"]')).toBeNull();
  });

  it('preserves an in-flight completion when org.get hydrates from empty or matching currentOrg', async () => {
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([segment], 'm1'));
    mockApi.client.setQueryData(resultsKey('m1'), { meetingId: 'm1' });

    const orgDeferred = createDeferred<{ orgId?: string; id?: string; slug?: string; role: string }>();
    mockApi.orgGetHandler = () => orgDeferred.promise;

    const deferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = () => deferred.promise;
    const invalidateSpy = vi.spyOn(mockApi.client, 'invalidateQueries');

    const { container, render } = createMountedRoot();
    // Initial render has getCurrentOrg() === null and pending org.get (empty scope).
    await render(<MeetingVoiceCues meetingId="m1" />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="voice-cues-find"]'));
    });

    // Hydrate org.get from empty scope while the request is in flight.
    await act(async () => {
      orgDeferred.resolve({ orgId: 'org-1', slug: 'org-a', role: 'owner' });
    });
    await flushAsync();

    await act(async () => {
      deferred.resolve({ meetingId: 'm1', found: 1, created: 1, duplicate: 0, empty: 0, full: 0 });
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="voice-cues-done"]')?.textContent).toContain('1 draft item added from the cues.');
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: resultsKey('m1') });
  });

  it('clears state and drops stale completions and invalidations across org switches via orgSlug prop and org.get cache', async () => {
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([segment], 'm1'));
    mockApi.client.setQueryData(resultsKey('m1'), { meetingId: 'm1' });

    const orgADeferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = () => orgADeferred.promise;
    const invalidateSpy = vi.spyOn(mockApi.client, 'invalidateQueries');

    const { container, render } = createMountedRoot();
    await render(<MeetingVoiceCues meetingId="m1" orgSlug="org-a" />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="voice-cues-find"]'));
    });

    await render(<MeetingVoiceCues meetingId="m1" orgSlug="org-b" />);
    await act(async () => {
      orgADeferred.resolve({ meetingId: 'm1', found: 2, created: 2, duplicate: 0, empty: 0, full: 0 });
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="voice-cues-done"]')).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Without orgSlug prop, org.get query data fences across org switches.
    mockApi.client.setQueryData(['org', 'get'], { orgId: 'org-1', slug: 'org-a', role: 'owner' });
    const orgQueryDeferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = () => orgQueryDeferred.promise;

    await render(<MeetingVoiceCues meetingId="m1" />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="voice-cues-find"]'));
    });

    await act(async () => {
      mockApi.client.setQueryData(['org', 'get'], { orgId: 'org-2', slug: 'org-b', role: 'owner' });
    });
    await flushAsync();

    await act(async () => {
      orgQueryDeferred.resolve({ meetingId: 'm1', found: 1, created: 1, duplicate: 0, empty: 0, full: 0 });
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="voice-cues-done"]')).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates the mutated meeting results cache on same-org unmount, and drops invalidation if the active org changed before settlement', async () => {
    setCurrentOrg('org-a');
    mockApi.client.setQueryData(transcriptKey('m1'), transcript([segment], 'm1'));
    mockApi.client.setQueryData(resultsKey('m1'), { meetingId: 'm1' });

    const sameOrgDeferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = () => sameOrgDeferred.promise;
    const invalidateSpy = vi.spyOn(mockApi.client, 'invalidateQueries');

    const { container, root, render } = createMountedRoot();
    await render(<MeetingVoiceCues meetingId="m1" orgSlug="org-a" />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="voice-cues-find"]'));
    });

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    await act(async () => {
      sameOrgDeferred.resolve({ meetingId: 'm1', found: 1, created: 1, duplicate: 0, empty: 0, full: 0 });
    });
    await flushAsync();

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: resultsKey('m1') });

    // Unmount followed by org switch must drop cache invalidation for the new org.
    invalidateSpy.mockClear();
    const crossOrgDeferred = createDeferred<VoiceCueDrafted>();
    mockApi.draftHandler = () => crossOrgDeferred.promise;

    const second = createMountedRoot();
    await second.render(<MeetingVoiceCues meetingId="m1" orgSlug="org-a" />);
    await act(async () => {
      clickNode(second.container.querySelector('[data-testid="voice-cues-find"]'));
    });
    await act(async () => {
      second.root.unmount();
    });
    domHarness.setMountedRoot(null);
    setCurrentOrg('org-b');

    await act(async () => {
      crossOrgDeferred.resolve({ meetingId: 'm1', found: 1, created: 1, duplicate: 0, empty: 0, full: 0 });
    });
    await flushAsync();

    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});
