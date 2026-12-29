// SPDX-License-Identifier: AGPL-3.0-only
// The results panel of a meeting (#11468): one meeting's drafts and late answers never reach another meeting or org, a double click sends one request,
// a save reads only its own meeting again, text with nothing to see is not sent, and the ids of the panel are its own.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionItemView, MeetingResults as Results } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000000010';
const MEETING_2 = '00000000-0000-4000-8000-000000000020';
const ORG_1 = '00000000-0000-4000-8000-0000000000a1';
const ORG_2 = '00000000-0000-4000-8000-0000000000a2';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const READER_LAN = 'abcdef22-2222-4222-8222-222222222222';
const ITEM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

type Input = Record<string, unknown>;
const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  calls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  handlers: {} as Record<string, (input: Record<string, unknown>) => Promise<unknown>>,
  results: {} as Record<string, unknown>,
  invalidatedKeys: [] as string[],
}));

vi.mock('../src/lib/api-base.ts', () => ({ serverOrigin: () => 'http://localhost:3000' }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const invalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    state.invalidatedKeys.push(JSON.stringify(filters?.queryKey));
    return invalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const route = path.join('.');
        if (prop === 'queryOptions') {
          return (opts?: { input?: Input }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: () => (route === 'meetings.results.get' ? Promise.resolve(state.results[String(opts?.input?.meetingId)]) : new Promise(() => undefined)),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        if (prop === 'call') {
          return async (input: Input = {}) => {
            state.calls.push({ route, input });
            return state.handlers[route]?.(input) ?? {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: vi.fn(async () => ({ blob: async () => new Blob([]) })),
    fetchVideoTicket: vi.fn(async () => ({ ticket: 't1', expiresInSeconds: 60 })),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
    setCurrentOrg: vi.fn(),
    assembleLivePieces: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'meetings'], aiEnabled: false }) }));

vi.mock('../src/i18n/provider.tsx', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLocaleSetting: () => ({ locale: 'en' as const, setLocale: () => undefined }),
  useFormat: () => ({
    date: (v: string | null | undefined) => v ?? '',
    dateTime: (v: string | null | undefined) => v ?? '',
    time: (v: string | null | undefined) => v ?? '',
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    decimal: (v: string) => v,
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string | null | undefined, currency = 'VND') => `${amount ?? ''} ${currency}`,
    fileSize: (bytes: number) => `${bytes} B`,
    monthYear: (v: string) => v.slice(0, 7),
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children }: { children?: ReactNode }) => createElement('a', { href: '#' }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingResults, SpeakerSuggestions, cleanTypedLine, cleanTypedText, memberLabel } = await import('../src/components/meeting-results.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInto(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function choose(node: FakeDomNode, value: string): void {
  for (const option of node.querySelectorAll('option')) option.selected = option.value === value;
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

const click = (node: FakeDomNode) => node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
const submit = (node: FakeDomNode) => node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const makeItem = (over: Partial<ActionItemView> = {}): ActionItemView => ({
  id: ITEM_ID,
  updatedAt: '2026-12-16T08:00:00.000Z',
  stage: 'draft',
  status: 'suggested',
  title: 'Gửi báo giá',
  who: 'Lan',
  whoUserId: READER_LAN,
  when: '',
  whenDate: null,
  transcriptSeconds: null,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: false,
  suggestion: null,
  ...over,
});

const makeDraft = (over: Partial<NonNullable<Results['draft']>> = {}): NonNullable<Results['draft']> => ({
  id: 'r-draft',
  feature: 'manual',
  stage: 'draft',
  summary: 'Chốt giá',
  decisions: [],
  tainted: false,
  ...over,
});

function seedOrg(orgId: string): void {
  state.client.setQueryData(['org', 'get'], {
    orgId,
    role: 'member',
    name: 'Acme',
    members: [
      { userId: RECORDER_ID, displayName: 'Chủ tọa', email: 'rec@example.com', role: 'member' },
      { userId: READER_LAN, displayName: 'Chị Lan', email: 'lan@example.com', role: 'member' },
    ],
  });
}

function seedResults(meetingId: string, over: Partial<Results> = {}): void {
  const results: Results = { meetingId, isRecorder: true, draft: null, published: null, items: [], transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', ...over };
  state.results[meetingId] = results;
  state.client.setQueryData(['meetings', 'results', 'get', { meetingId }], results);
  state.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId }], { meetingId, enabled: false });
}

const callsTo = (route: string) => state.calls.filter((c) => c.route === route).map((c) => c.input);

describe('typed text and member names', () => {
  it('drops what nobody can see and keeps line breaks, joined emoji and Vietnamese letters', () => {
    for (const blank of ['\u200B', '\u202E\u2066', '\u2800 \u3164', '\uFE0F', '\u200D', '\u0000\u0007', '\uD800']) {
      expect(cleanTypedText(blank)).toBe('');
      expect(cleanTypedLine(blank)).toBe('');
    }
    expect(cleanTypedText(' Vie\u0323\u0302t\r\nNam\u2028x ')).toBe('Việt\nNam\nx');
    expect(cleanTypedText('👨\u200D👩\u200D👧 ❤\uFE0F')).toBe('👨\u200D👩\u200D👧 ❤\uFE0F');
    expect(cleanTypedLine('Gọi\u200B\tLan\nhôm nay')).toBe('Gọi Lan hôm nay');
  });

  it('finds a member whatever the case of the id, and reads a name nobody can see as no name', () => {
    const members = [
      { userId: READER_LAN, displayName: '\u202EChị Lan', email: 'lan@example.com' },
      { userId: RECORDER_ID, displayName: '\u200B\u2800', email: 'rec@example.com' },
    ];
    expect(memberLabel(members, READER_LAN.toUpperCase(), 'Unknown')).toBe('Chị Lan');
    expect(memberLabel(members, RECORDER_ID, 'Unknown')).toBe('rec@example.com');
    expect(memberLabel(members, MEETING_1, 'Unknown')).toBe('Unknown');
  });
});

describe('MeetingResults hardening', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.calls = [];
    state.handlers = {};
    state.results = {};
    state.invalidatedKeys = [];
    state.client.setQueryData(['me', 'get'], { userId: RECORDER_ID });
    state.client.setQueryData(['chart', 'get'], { positions: [] });
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  async function mount(meetingId = MEETING_1) {
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const show = async (id: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <MeetingResults meetingId={id} readers={[READER_LAN]} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    await show(meetingId);
    const get = (testId: string) => container.querySelector(`[data-testid="${testId}"]`)!;
    const labelled = (label: string) => container.querySelector(`[aria-label="${label}"]`)!;
    return { container, show, get, labelled, title: () => labelled(en.meetings.results.itemTitle) };
  }

  it('starts empty on another meeting, and a late answer of the first one leaves the second alone', async () => {
    seedOrg(ORG_1);
    seedResults(MEETING_1);
    seedResults(MEETING_2);
    const created = deferred<unknown>();
    state.handlers['meetings.actionItems.create'] = () => created.promise;
    const view = await mount();
    await act(async () => typeInto(view.title(), 'Việc của họp một'));
    await act(async () => typeInto(view.labelled(en.meetings.results.summary), 'Tóm tắt họp một'));
    await act(async () => submit(view.get('new-item-form')));

    await view.show(MEETING_2);
    expect(view.title().value).toBe('');
    expect(view.labelled(en.meetings.results.summary).value).toBe('');
    await act(async () => typeInto(view.title(), 'Việc của họp hai'));
    state.invalidatedKeys = [];
    created.resolve({ itemId: ITEM_ID });
    await settle();

    expect(view.title().value).toBe('Việc của họp hai');
    expect(state.invalidatedKeys.length).toBeGreaterThan(0);
    expect(state.invalidatedKeys.every((key) => key.includes(MEETING_1))).toBe(true);
  });

  it('starts empty in another org, but keeps what was typed while the org was loading', async () => {
    seedResults(MEETING_1);
    const view = await mount();
    await act(async () => typeInto(view.title(), 'Gọi khách'));
    await act(async () => seedOrg(ORG_1));
    await settle();
    expect(view.title().value).toBe('Gọi khách');
    await act(async () => seedOrg(ORG_2));
    await settle();
    expect(view.title().value).toBe('');
  });

  it('clears a failed share when the meeting changes', async () => {
    seedOrg(ORG_1);
    seedResults(MEETING_1, { draft: makeDraft() });
    seedResults(MEETING_2, { draft: makeDraft({ id: 'r-2' }) });
    state.handlers['meetings.results.publish'] = () => Promise.reject(new Error('share failed'));
    const view = await mount();
    await act(async () => click(view.get('publish-results-button')));
    await settle();
    expect(view.container.textContent).toContain('share failed');
    await view.show(MEETING_2);
    expect(view.container.textContent).not.toContain('share failed');
  });

  it('adds one item for a double submit, with clean text, and lets the next one through', async () => {
    seedOrg(ORG_1);
    seedResults(MEETING_1);
    const view = await mount();
    await act(async () => typeInto(view.title(), ' Gọi\u200B khách '));
    await act(async () => {
      submit(view.get('new-item-form'));
      submit(view.get('new-item-form'));
    });
    await settle();
    expect(callsTo('meetings.actionItems.create')).toHaveLength(1);
    expect(callsTo('meetings.actionItems.create')[0]).toMatchObject({ meetingId: MEETING_1, title: 'Gọi khách', whenDate: null });
    expect(view.title().value).toBe('');
    await act(async () => typeInto(view.title(), 'Việc nữa'));
    await act(async () => submit(view.get('new-item-form')));
    await settle();
    expect(callsTo('meetings.actionItems.create')).toHaveLength(2);
  });

  it('does not add an item with an invisible title, a half-typed date or an open composition', async () => {
    seedOrg(ORG_1);
    seedResults(MEETING_1);
    const view = await mount();
    const form = () => view.get('new-item-form');
    await act(async () => typeInto(view.title(), '\u200B\u202E'));
    expect(view.get('new-item-submit').disabled).toBe(true);
    await act(async () => submit(form()));

    await act(async () => typeInto(view.title(), 'Gọi khách'));
    expect(view.get('new-item-submit').disabled).toBe(false);
    await act(async () => view.title().dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true }));
    await act(async () => submit(form()));
    let sent = true;
    await act(async () => {
      sent = view.title().dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
    });
    expect(sent).toBe(false);
    await act(async () => view.title().dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true }));

    const date = view.labelled(en.meetings.results.date);
    await act(async () => typeInto(date, '12/'));
    expect(view.get('new-item-submit').disabled).toBe(true);
    // The fake DOM keeps no custom message: this is what the field reports in a browser.
    Object.defineProperty(date, 'validity', { value: { customError: true }, configurable: true });
    await act(async () => submit(form()));
    expect(callsTo('meetings.actionItems.create')).toHaveLength(0);

    Object.defineProperty(date, 'validity', { value: { customError: false }, configurable: true });
    await act(async () => typeInto(date, '18/12/2026'));
    expect(view.get('new-item-submit').disabled).toBe(false);
    await act(async () => submit(form()));
    await settle();
    expect(callsTo('meetings.actionItems.create')).toEqual([expect.objectContaining({ title: 'Gọi khách', whenDate: '2026-12-18' })]);
  });

  it('saves the summary once for a double click and reads only this meeting again', async () => {
    seedOrg(ORG_1);
    seedResults(MEETING_1);
    const view = await mount();
    const save = () => view.get('save-summary-button');
    await act(async () => typeInto(view.labelled(en.meetings.results.summary), '\u200B\u2800'));
    expect(save().disabled).toBe(true);
    await act(async () => typeInto(view.labelled(en.meetings.results.summary), 'Chốt\u202E giá'));
    await act(async () => typeInto(view.labelled(en.meetings.results.decisions), 'Giữ giá\n\u200B\nGiao thứ sáu'));
    await act(async () => {
      click(save());
      click(save());
    });
    await settle();
    expect(callsTo('meetings.results.saveSummary')).toEqual([expect.objectContaining({ meetingId: MEETING_1, summary: 'Chốt giá', decisions: ['Giữ giá', 'Giao thứ sáu'] })]);
    expect(state.invalidatedKeys.toSorted()).toEqual([
      JSON.stringify(['meetings', 'followup', 'draft', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'results', 'get', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'transcript', 'redactCandidates', { meetingId: MEETING_1 }]),
    ]);
  });

  it('shares, reviews and accepts once for a double click, each reading only this meeting again', async () => {
    seedOrg(ORG_1);
    const cases: Array<{ button: string; route: string; results: Partial<Results> }> = [
      { button: 'publish-results-button', route: 'meetings.results.publish', results: { draft: makeDraft() } },
      { button: 'review-draft-button', route: 'meetings.results.review', results: { draft: makeDraft({ tainted: true }) } },
      { button: 'accept-clean-button', route: 'meetings.actionItems.acceptClean', results: { items: [makeItem({ clean: true })] } },
    ];
    for (const { button, route, results } of cases) {
      seedResults(MEETING_1, results);
      state.invalidatedKeys = [];
      const view = await mount();
      await act(async () => {
        click(view.get(button));
        click(view.get(button));
      });
      await settle();
      expect(callsTo(route), route).toHaveLength(1);
      expect(state.invalidatedKeys, route).toContain(JSON.stringify(['meetings', 'results', 'get', { meetingId: MEETING_1 }]));
      expect(state.invalidatedKeys.every((key) => key.includes(MEETING_1)), route).toBe(true);
      await harness.teardownScopedDom();
    }
  });

  it('changes the template once, under an id of its own', async () => {
    seedOrg(ORG_1);
    seedResults(MEETING_1);
    const view = await mount();
    const select = view.container.querySelector('[data-minutes-template-select]')!;
    expect(select.getAttribute('id')).toBeTruthy();
    expect(select.getAttribute('id')).not.toBe('minutes-template');
    const label = view.get('template-picker').querySelector('label')!;
    expect(label.getAttribute('for')).toBe(select.getAttribute('id'));
    await act(async () => {
      choose(select, 'customer');
      choose(select, 'briefing');
    });
    await settle();
    expect(callsTo('meetings.setTemplate')).toEqual([{ meetingId: MEETING_1, summaryTemplate: 'customer' }]);
    expect(state.invalidatedKeys).toEqual([JSON.stringify(['meetings', 'get', { meetingId: MEETING_1 }])]);
  });

  it('asks Vy who a name is once for a double click', async () => {
    seedOrg(ORG_1);
    seedResults(MEETING_1, { items: [makeItem({ stage: 'published', who: 'Tí bên kho', whoUserId: null })] });
    state.client.setQueryData(['meetings', 'assignee', 'status'], { enabled: true, reason: null, estimate: null });
    state.handlers['meetings.assignee.suggest'] = async () => ({ state: 'none', suggestion: null, errorCode: null });
    const view = await mount();
    await act(async () => {
      click(view.get('assignee-ask-button'));
      click(view.get('assignee-ask-button'));
    });
    await settle();
    expect(callsTo('meetings.assignee.suggest')).toEqual([{ itemId: ITEM_ID }]);
  });

  it('names a speaker and reads only this meeting again', async () => {
    seedOrg(ORG_1);
    state.client.setQueryData(['meetings', 'results', 'speakerSuggestions', { meetingId: MEETING_1, runId: 'run-1' }], {
      meetingId: MEETING_1,
      runId: 'run-1',
      suggestions: [{ label: 'Speaker 1', name: 'Chị Lan', seconds: 5 }],
    });
    state.handlers['meetings.results.nameSpeaker'] = async () => ({ meetingId: MEETING_1, name: 'Chị Lan', lines: 2 });
    const container = new FakeDomNode(1, 'div');
    harness.installScopedDom().appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <SpeakerSuggestions meetingId={MEETING_1} runId="run-1" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => click(container.querySelector('button')!));
    await settle();
    expect(callsTo('meetings.results.nameSpeaker')).toHaveLength(1);
    expect(state.invalidatedKeys).toEqual([
      JSON.stringify(['meetings', 'transcript', 'get', { meetingId: MEETING_1 }]),
      JSON.stringify(['meetings', 'speakingStyle', 'get', { meetingId: MEETING_1 }]),
    ]);
  });

  it('describes the share button by the note beside it while an item is being edited', async () => {
    seedOrg(ORG_1);
    seedResults(MEETING_1, { items: [makeItem()] });
    const view = await mount();
    await act(async () => click(view.get('action-item-edit-button')));
    const noteId = view.get('publish-item-edit-guard').getAttribute('id');
    expect(noteId).toBeTruthy();
    expect(view.get('publish-results-button').getAttribute('aria-describedby')).toBe(noteId);
    expect(view.get('action-item-edit-bulk-guard').getAttribute('id')).not.toBe(noteId);
  });
});
