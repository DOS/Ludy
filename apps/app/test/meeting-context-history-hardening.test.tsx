// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for MeetingContextHistory (#10701):
// - Cross-meeting, cross-org (slug), and scope-change resets for selectedScope and copy feedback
// - Synchronous carryingRef double-click lock, disabled={isPending}, mounted/epoch guards, and rAF cancellation
// - Scoped React useId() DOM IDs and ref-based carried badge focus across duplicate instances
// - 44px phone touch targets (max-md:min-h-11) on filter pills, filterAll, Copy, and Carry buttons
// - Empty copy payload guard, mixed-case UUID scope matching, Vietnamese NFC / unsafe Unicode sanitization,
//   invalid date guards, and defensive null/non-array summary guards (100% AI-off)
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTES_BODY_MAX, type MeetingContextHistory as MeetingContextHistoryData } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ME = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const LAN = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const PROJECT_ID_LOWER = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a61';
const PROJECT_ID_UPPER = '0198A0B4-3C5D-7E6F-8A9B-0C1D2E3F4A61';
const PARTY_ID_LOWER = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a62';
const PROJECT_SCOPE = { kind: 'project' as const, targetId: PROJECT_ID_LOWER, label: 'ERP Rollout' };
const PARTY_SCOPE = { kind: 'party' as const, targetId: PARTY_ID_LOWER, label: 'Acme Vietnam' };

interface NotesGetResult {
  body: string;
  updatedAt: string | null;
}

interface NotesSaveInput {
  meetingId: string;
  body: string;
  basedOn: string | null;
}

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  notesGetCalls: [] as Array<{ meetingId: string }>,
  notesGetHandler: null as null | ((input: { meetingId: string }) => Promise<NotesGetResult>),
  notesSaveCalls: [] as NotesSaveInput[],
  notesSaveHandler: null as null | ((input: NotesSaveInput) => Promise<{ updatedAt: string }>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  const keyFor = (path: string[], opts?: { input?: unknown }) =>
    opts && 'input' in opts ? [...path, { input: opts.input }] : path;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: keyFor(path, opts),
            queryFn: () => Promise.reject(new Error(`unexpected query: ${path.join('.')}`)),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => keyFor(path, opts);
        if (prop === 'call') {
          return (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.results.notesGet') {
              const typed = input as { meetingId: string };
              mockState.notesGetCalls.push(typed);
              if (mockState.notesGetHandler) return mockState.notesGetHandler(typed);
              return Promise.resolve({ body: '', updatedAt: '2026-11-12T00:00:00.000Z' });
            }
            if (route === 'meetings.results.notesSave') {
              const typed = input as NotesSaveInput;
              mockState.notesSaveCalls.push(typed);
              if (mockState.notesSaveHandler) return mockState.notesSaveHandler(typed);
              return Promise.resolve({ updatedAt: '2026-11-12T01:00:00.000Z' });
            }
            return Promise.reject(new Error(`unexpected call: ${route}`));
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: { slug?: string; id?: string };
    search?: Record<string, string | undefined>;
    [key: string]: unknown;
  }) => {
    const base = (to ?? '/$slug/meetings/$id').replace('$slug', params?.slug ?? 'org').replace('$id', params?.id ?? '');
    const qs = search
      ? new URLSearchParams(Object.entries(search).filter((e): e is [string, string] => typeof e[1] === 'string')).toString()
      : '';
    return (
      <a href={qs ? `${base}?${qs}` : base} {...rest}>
        {children}
      </a>
    );
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingContextHistory,
  activeContextScopes,
  filterContextHistoryMeetings,
  formatContextDate,
  formatScopeChipLabel,
  sanitizeContextText,
  scopeFilterKey,
  summarizeContextHistoryMeetings,
} = await import('../src/components/meeting-context-history.tsx');

function historyKeyOf(meetingId: string) {
  return ['meetings', 'series', 'contextHistory', { input: { meetingId } }] as const;
}

function sampleHistory(over: Partial<MeetingContextHistoryData> = {}): MeetingContextHistoryData {
  return {
    meetingId: 'm-now-1',
    scopes: [PROJECT_SCOPE, PARTY_SCOPE],
    meetings: [
      {
        meetingId: 'm-prev-1',
        title: 'Sprint 4 review',
        startedAt: '2026-11-12T02:00:00.000Z',
        matchedScopes: [PROJECT_SCOPE],
        decisions: ['Freeze invoice layout for pilot'],
        openItems: [
          {
            id: 'item-1',
            title: 'Send revised quote',
            who: 'Lan',
            whoUserId: LAN,
            assigneeSeat: null,
            when: 'Friday',
            whenDate: null,
            assigned: true,
            taskStatus: 'in_progress',
            due: '2026-12-01T00:00:00.000Z',
          },
        ],
      },
      {
        meetingId: 'm-prev-2',
        title: 'Customer kickoff',
        startedAt: '2026-11-05T02:00:00.000Z',
        matchedScopes: [PARTY_SCOPE],
        decisions: ['Deliver onboarding checklist'],
        openItems: [],
      },
    ],
    hasMore: false,
    totalDecisions: 2,
    totalOpenItems: 1,
    ...over,
  };
}

function seedIdentity() {
  mockState.client.setQueryData(['org', 'get'], {
    role: 'member',
    members: [
      { userId: ME, email: 'me@example.com', displayName: 'Me', role: 'member' },
      { userId: LAN, email: 'lan@example.com', displayName: 'Chị Lan', role: 'member' },
    ],
  });
  mockState.client.setQueryData(['me', 'get'], { userId: ME });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('MeetingContextHistory pure helper hardening (#10701)', () => {
  it('normalizes mixed-case and padded UUIDs in scopeFilterKey, activeContextScopes, and filterContextHistoryMeetings', () => {
    const upperPadded = { kind: 'project' as const, targetId: `  ${PROJECT_ID_UPPER}  `, label: 'ERP Rollout' };
    const lowerScope = { kind: 'project' as const, targetId: PROJECT_ID_LOWER, label: 'ERP Rollout' };

    expect(scopeFilterKey(upperPadded)).toBe(`project:${PROJECT_ID_LOWER}`);
    expect(scopeFilterKey(upperPadded)).toBe(scopeFilterKey(lowerScope));

    const data = sampleHistory({
      scopes: [upperPadded, lowerScope, PARTY_SCOPE],
      meetings: [
        {
          ...sampleHistory().meetings[0]!,
          matchedScopes: [lowerScope],
        },
        {
          ...sampleHistory().meetings[1]!,
          matchedScopes: [{ kind: 'party', targetId: PARTY_ID_LOWER.toUpperCase(), label: 'Acme Vietnam' }],
        },
      ],
    });

    const active = activeContextScopes(data.scopes, data.meetings);
    expect(active).toHaveLength(2);
    expect(active.map(scopeFilterKey)).toEqual([`project:${PROJECT_ID_LOWER}`, `party:${PARTY_ID_LOWER}`]);

    const filteredUpperKey = filterContextHistoryMeetings(data.meetings, `project:${PROJECT_ID_UPPER}`);
    expect(filteredUpperKey.map((m) => m.meetingId)).toEqual(['m-prev-1']);
    const filteredPartyUpper = filterContextHistoryMeetings(data.meetings, `party: ${PARTY_ID_LOWER.toUpperCase()} `);
    expect(filteredPartyUpper.map((m) => m.meetingId)).toEqual(['m-prev-2']);
  });

  it('normalizes Vietnamese NFD to NFC and strips control, format/bidi, line-separator, and lone-surrogate characters', () => {
    const nfd = 'Du\u031b\u0323 a\u0301n Quy\u0301 1';
    const expectedNfc = 'Dự án Quý 1'.normalize('NFC');
    expect(sanitizeContextText(nfd)).toBe(expectedNfc);
    expect(formatScopeChipLabel({ kind: 'project', label: nfd }, 'Du\u031b\u0323 a\u0301n')).toBe(
      `${'Dự án'.normalize('NFC')}: ${expectedNfc}`,
    );

    const poisoned = '\u202E\u0000\uD800ERP\u0007\u200B\u2028Rollout\u2029\uDC00 🚀';
    expect(sanitizeContextText(poisoned)).toBe('ERP Rollout 🚀');
    expect(formatScopeChipLabel({ kind: 'project', label: poisoned }, 'Project')).toBe('Project: ERP Rollout 🚀');

    // Invisible-only labels fall back cleanly to the kind label alone.
    expect(formatScopeChipLabel({ kind: 'project', label: '\u202E\u200B\u0000\uD800\u2028' }, 'Project')).toBe('Project');
  });

  it('guards invalid dates cleanly without throwing or returning Invalid Date', () => {
    expect(formatContextDate('2026-11-12T02:00:00.000Z')).toBe('2026-11-12');
    // Vietnam UTC+7 rolls UTC 18:00 into the next calendar day.
    expect(formatContextDate('2026-11-30T18:00:00.000Z')).toBe('2026-12-01');
    expect(formatContextDate('not-a-date')).toBeNull();
    expect(formatContextDate('')).toBeNull();
    expect(formatContextDate('   ')).toBeNull();
    expect(formatContextDate(null)).toBeNull();
    expect(formatContextDate(undefined)).toBeNull();
    expect(formatContextDate('99999999999999999999999')).toBeNull();
  });

  it('guards summarizeContextHistoryMeetings against null, non-array, and malformed element inputs', () => {
    expect(summarizeContextHistoryMeetings(null)).toEqual({ meetings: 0, decisions: 0, openItems: 0 });
    expect(summarizeContextHistoryMeetings(undefined)).toEqual({ meetings: 0, decisions: 0, openItems: 0 });
    expect(summarizeContextHistoryMeetings('bad' as unknown as MeetingContextHistoryData['meetings'])).toEqual({
      meetings: 0,
      decisions: 0,
      openItems: 0,
    });

    const malformed = [
      null,
      undefined,
      {
        meetingId: 'm-1',
        title: 'Valid',
        startedAt: '2026-11-12T02:00:00.000Z',
        matchedScopes: [PROJECT_SCOPE],
        decisions: ['Dec 1', null, 123, 'Dec 2'],
        openItems: [
          null,
          { id: 'i1', taskHidden: false },
          { id: 'i2', taskHidden: true },
          { id: 'i3' },
        ],
      },
      {
        meetingId: 'm-2',
        title: 'Missing arrays',
        startedAt: '2026-11-11T02:00:00.000Z',
        matchedScopes: null,
        decisions: null,
        openItems: undefined,
      },
    ] as unknown as MeetingContextHistoryData['meetings'];

    expect(summarizeContextHistoryMeetings(malformed)).toEqual({ meetings: 2, decisions: 2, openItems: 2 });
  });
});

describe('MeetingContextHistory mounted DOM hardening (#10701)', () => {
  const domHarness = createScopedDomHarness();
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    mockState.client.clear();
    mockState.notesGetCalls.length = 0;
    mockState.notesGetHandler = null;
    mockState.notesSaveCalls.length = 0;
    mockState.notesSaveHandler = null;
    seedIdentity();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (value: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function mount(node: ReactNode, locale: 'en' | 'vi' = 'en') {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <StrictMode>
              <QueryClientProvider client={mockState.client}>
                <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                  {nextNode}
                </IntlProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
          await flushMicrotasks();
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
          await flushMicrotasks();
        });
        domHarness.setMountedRoot(null);
      },
    };
  }

  it('resets selectedScope and copy feedback across scope, meetingId, and slug switches and enforces 44px phone targets', async () => {
    const copied: string[] = [];
    const writeText = vi.fn(async (value: string) => {
      copied.push(value);
    });
    stubClipboard(writeText);

    mockState.client.setQueryData(historyKeyOf('m-now-1'), sampleHistory({ meetingId: 'm-now-1' }));
    mockState.client.setQueryData(historyKeyOf('m-now-2'), sampleHistory({ meetingId: 'm-now-2' }));

    const view = mount(<MeetingContextHistory slug="org-a" meetingId="m-now-1" isRecorder />);
    await view.render();

    const copyBtn = () => view.container.querySelector('[data-testid="context-history-copy"]')!;
    const copyStatus = () => view.container.querySelector('[data-testid="context-history-copy-status"]')?.textContent ?? '';
    const filterAllBtn = () => view.container.querySelector('[data-testid="context-history-filter-all"]')!;
    const scopeBtns = () => view.container.querySelectorAll('[data-testid="context-history-filter"]');
    const carryBtns = () => view.container.querySelectorAll('[data-testid="context-history-carry"]');

    // 44px phone touch targets on Copy, filterAll, every scope filter pill, and Carry buttons.
    expect(copyBtn().className).toContain('max-md:min-h-11');
    expect(filterAllBtn().className).toContain('max-md:min-h-11');
    expect(scopeBtns()).toHaveLength(2);
    for (const btn of scopeBtns()) {
      expect(btn.className).toContain('max-md:min-h-11');
    }
    expect(carryBtns()).toHaveLength(1);
    expect(carryBtns()[0]!.className).toContain('max-md:min-h-11');

    // Select Project filter -> filter narrows to 1 meeting and aria-pressed updates.
    await act(async () => {
      clickNode(scopeBtns()[0]);
      await flushMicrotasks();
    });
    expect(filterAllBtn().getAttribute('aria-pressed')).toBe('false');
    expect(scopeBtns()[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelectorAll('[data-testid="context-history-meeting"]')).toHaveLength(1);

    // Copy filtered context -> "Copied." appears.
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copied[0]).toContain('Sprint 4 review');
    expect(copied[0]).not.toContain('Customer kickoff');
    expect(copyStatus()).toBe(en.meetings.contextHistory.copied);

    // Switching scope resets copy feedback immediately.
    await act(async () => {
      clickNode(scopeBtns()[1]);
      await flushMicrotasks();
    });
    expect(copyStatus()).toBe('');
    expect(scopeBtns()[1]!.getAttribute('aria-pressed')).toBe('true');

    // Copy again under Party filter, then switch meetingId -> resets both selectedScope and copy feedback.
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copyStatus()).toBe(en.meetings.contextHistory.copied);

    await view.render(<MeetingContextHistory slug="org-a" meetingId="m-now-2" isRecorder />);
    expect(filterAllBtn().getAttribute('aria-pressed')).toBe('true');
    expect(scopeBtns()[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(scopeBtns()[1]!.getAttribute('aria-pressed')).toBe('false');
    expect(view.container.querySelectorAll('[data-testid="context-history-meeting"]')).toHaveLength(2);
    expect(copyStatus()).toBe('');

    // Filter + copy on org-a, then switch slug to org-b -> resets both selectedScope and copy feedback.
    await act(async () => {
      clickNode(scopeBtns()[0]);
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copyStatus()).toBe(en.meetings.contextHistory.copied);

    await view.render(<MeetingContextHistory slug="org-b" meetingId="m-now-2" isRecorder />);
    expect(filterAllBtn().getAttribute('aria-pressed')).toBe('true');
    expect(scopeBtns()[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(copyStatus()).toBe('');
  });

  it('prevents rapid double-click carry races via synchronous carryingRef lock and disabled={isPending}', async () => {
    const notesGetDeferred = createDeferred<NotesGetResult>();
    const notesSaveDeferred = createDeferred<{ updatedAt: string }>();
    mockState.notesGetHandler = () => notesGetDeferred.promise;
    mockState.notesSaveHandler = () => notesSaveDeferred.promise;
    mockState.client.setQueryData(historyKeyOf('m-now-1'), sampleHistory({ meetingId: 'm-now-1' }));

    const view = mount(<MeetingContextHistory slug="org-a" meetingId="m-now-1" isRecorder />);
    await view.render();

    const carryBtn = () => view.container.querySelector('[data-testid="context-history-carry"]');
    expect(carryBtn()).not.toBeNull();
    expect(carryBtn()!.disabled).toBe(false);

    // Rapid synchronous double-click within the same tick before React re-renders.
    await act(async () => {
      const btn = carryBtn()!;
      clickNode(btn);
      clickNode(btn);
      await flushMicrotasks();
    });

    expect(mockState.notesGetCalls).toEqual([{ meetingId: 'm-now-1' }]);
    expect(mockState.notesSaveCalls).toEqual([]);
    expect(carryBtn()!.disabled).toBe(true);

    // Resolve notesGet -> triggers single notesSave.
    await act(async () => {
      notesGetDeferred.resolve({ body: '- Existing note', updatedAt: '2026-11-12T00:00:00.000Z' });
      await flushMicrotasks();
    });
    expect(mockState.notesSaveCalls).toHaveLength(1);
    expect(mockState.notesSaveCalls[0]).toEqual({
      meetingId: 'm-now-1',
      body: '- Existing note\n- Send revised quote (Chị Lan)',
      basedOn: '2026-11-12T00:00:00.000Z',
    });

    // Resolve notesSave -> Carry button disappears and Carried status renders.
    await act(async () => {
      notesSaveDeferred.resolve({ updatedAt: '2026-11-12T00:01:00.000Z' });
      await flushMicrotasks();
    });
    expect(carryBtn()).toBeNull();
    expect(view.container.querySelector('[data-testid="context-history-carried"]')?.textContent).toBe(
      en.meetings.series.carried,
    );
  });

  it('guards unmounted setFull updates and cancels scheduled rAF focus on unmount', async () => {
    const notesGetDeferred = createDeferred<NotesGetResult>();
    mockState.notesGetHandler = () => notesGetDeferred.promise;
    mockState.client.setQueryData(historyKeyOf('m-now-1'), sampleHistory({ meetingId: 'm-now-1' }));

    const view = mount(<MeetingContextHistory slug="org-a" meetingId="m-now-1" isRecorder />);
    await view.render();

    // Start carry, unmount before notesGet returns full notes -> no notesSave and no stale state error.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="context-history-carry"]'));
      await flushMicrotasks();
    });
    await view.unmount();

    await act(async () => {
      notesGetDeferred.resolve({ body: 'a'.repeat(NOTES_BODY_MAX), updatedAt: '2026-11-12T00:00:00.000Z' });
      await flushMicrotasks();
    });
    expect(mockState.notesSaveCalls).toHaveLength(0);
    await domHarness.teardownScopedDom();

    // Re-mount and verify rAF scheduled after notesSave is cancelled if unmounted before rAF fires.
    mockState.notesGetCalls.length = 0;
    mockState.notesSaveCalls.length = 0;
    mockState.notesGetHandler = () => Promise.resolve({ body: '', updatedAt: '2026-11-12T00:00:00.000Z' });
    mockState.notesSaveHandler = () => Promise.resolve({ updatedAt: '2026-11-12T00:01:00.000Z' });

    const view2 = mount(<MeetingContextHistory slug="org-a" meetingId="m-now-1" isRecorder />);
    let nextRafId = 100;
    const rafCallbacks = new Map<number, (t: number) => void>();
    const cancelledRafIds: number[] = [];
    (globalThis as unknown as { requestAnimationFrame: (cb: (t: number) => void) => number }).requestAnimationFrame = (
      cb: (t: number) => void,
    ) => {
      const id = ++nextRafId;
      rafCallbacks.set(id, cb);
      return id;
    };
    (globalThis as unknown as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = (id: number) => {
      cancelledRafIds.push(id);
      rafCallbacks.delete(id);
    };

    await view2.render();
    await act(async () => {
      clickNode(view2.container.querySelector('[data-testid="context-history-carry"]'));
      await flushMicrotasks();
    });
    expect(rafCallbacks.size).toBe(1);
    const [scheduledId, scheduledCb] = [...rafCallbacks.entries()][0]!;

    await view2.unmount();
    expect(cancelledRafIds).toContain(scheduledId);
    // Even if invoked manually after unmount, the callback safely no-ops without focusing.
    scheduledCb(0);
    expect(globalThis.document.activeElement).toBeNull();
  });

  it('cancels stale carry writes, full-note state, and rAF focus when meetingId changes mid-carry', async () => {
    const notesGetM1 = createDeferred<NotesGetResult>();
    mockState.notesGetHandler = (input) => {
      if (input.meetingId === 'm-now-1') return notesGetM1.promise;
      return Promise.resolve({ body: '', updatedAt: '2026-11-12T00:00:00.000Z' });
    };
    mockState.client.setQueryData(historyKeyOf('m-now-1'), sampleHistory({ meetingId: 'm-now-1' }));
    mockState.client.setQueryData(historyKeyOf('m-now-2'), sampleHistory({ meetingId: 'm-now-2' }));

    const view = mount(<MeetingContextHistory slug="org-a" meetingId="m-now-1" isRecorder />);
    let nextRafId = 200;
    const rafCallbacks = new Map<number, (t: number) => void>();
    const cancelledRafIds: number[] = [];
    (globalThis as unknown as { requestAnimationFrame: (cb: (t: number) => void) => number }).requestAnimationFrame = (
      cb: (t: number) => void,
    ) => {
      const id = ++nextRafId;
      rafCallbacks.set(id, cb);
      return id;
    };
    (globalThis as unknown as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = (id: number) => {
      cancelledRafIds.push(id);
      rafCallbacks.delete(id);
    };

    await view.render();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="context-history-carry"]'));
      await flushMicrotasks();
    });

    // Switch meetingId before m-now-1's notesGet resolves.
    await view.render(<MeetingContextHistory slug="org-a" meetingId="m-now-2" isRecorder />);
    await act(async () => {
      notesGetM1.resolve({ body: 'a'.repeat(NOTES_BODY_MAX), updatedAt: '2026-11-12T00:00:00.000Z' });
      await flushMicrotasks();
    });

    // m-now-1 stale result neither calls notesSave nor displays notesFull on m-now-2.
    expect(mockState.notesSaveCalls).toHaveLength(0);
    expect(view.container.textContent).not.toContain(en.meetings.series.notesFull);
    expect(view.container.querySelector('[data-testid="context-history-carry"]')?.disabled).toBe(false);

    // Carry on m-now-2 -> resolves and schedules rAF, then switch back to m-now-1 before rAF runs -> rAF cancelled and no stale Carried badge.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="context-history-carry"]'));
      await flushMicrotasks();
    });
    expect(mockState.notesSaveCalls).toHaveLength(1);
    expect(mockState.notesSaveCalls[0]!.meetingId).toBe('m-now-2');
    expect(rafCallbacks.size).toBe(1);
    const [scheduledId] = [...rafCallbacks.keys()];

    await view.render(<MeetingContextHistory slug="org-a" meetingId="m-now-1" isRecorder />);
    expect(cancelledRafIds).toContain(scheduledId);
    expect(view.container.querySelector('[data-testid="context-history-carried"]')?.textContent).toBe('');
    expect(view.container.querySelector('[data-testid="context-history-carry"]')).not.toBeNull();
  });

  it('produces distinct useId() DOM IDs across two instances with the same item.id and focuses the right badge via ref', async () => {
    mockState.client.setQueryData(historyKeyOf('m-now-1'), sampleHistory({ meetingId: 'm-now-1' }));

    const view = mount(
      <div>
        <div data-testid="instance-1">
          <MeetingContextHistory slug="org-a" meetingId="m-now-1" isRecorder />
        </div>
        <div data-testid="instance-2">
          <MeetingContextHistory slug="org-a" meetingId="m-now-1" isRecorder />
        </div>
      </div>,
    );

    const pendingRafs: Array<(t: number) => void> = [];
    (globalThis as unknown as { requestAnimationFrame: (cb: (t: number) => void) => number }).requestAnimationFrame = (
      cb: (t: number) => void,
    ) => {
      pendingRafs.push(cb);
      return pendingRafs.length;
    };

    await view.render();

    const inst1 = view.container.querySelector('[data-testid="instance-1"]')!;
    const inst2 = view.container.querySelector('[data-testid="instance-2"]')!;

    const carry1 = inst1.querySelector('[data-testid="context-history-carry"]')!;
    const carry2 = inst2.querySelector('[data-testid="context-history-carry"]')!;
    const badge1 = inst1.querySelector('[data-testid="context-history-carried"]')!;
    const badge2 = inst2.querySelector('[data-testid="context-history-carried"]')!;

    const desc1 = carry1.getAttribute('aria-describedby')!;
    const desc2 = carry2.getAttribute('aria-describedby')!;
    expect(desc1).toBeTruthy();
    expect(desc2).toBeTruthy();
    expect(desc1).not.toBe(desc2);
    expect(inst1.querySelector(`[id="${desc1}"]`)).not.toBeNull();
    expect(inst2.querySelector(`[id="${desc2}"]`)).not.toBeNull();
    expect(badge1.id).toBeTruthy();
    expect(badge2.id).toBeTruthy();
    expect(badge1.id).not.toBe(badge2.id);

    // Click Carry in instance 2 and flush rAF -> focus moves to instance 2's badge, not instance 1's.
    await act(async () => {
      clickNode(carry2);
      await flushMicrotasks();
    });
    expect(pendingRafs).toHaveLength(1);
    act(() => {
      pendingRafs[0]!(0);
    });
    expect(globalThis.document.activeElement).toBe(badge2);
    expect(globalThis.document.activeElement).not.toBe(badge1);
  });

  it('disables Copy on empty formatted payload, guards invalid dates in DOM, and sanitizes unsafe Unicode in Vietnamese UI', async () => {
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    // Meeting whose title is only a raw UUID, invalid dates, no decisions, and only a hidden task -> empty copy payload.
    const emptyCopyHistory: MeetingContextHistoryData = {
      meetingId: 'm-empty-copy',
      scopes: [{ kind: 'project', targetId: PROJECT_ID_UPPER, label: 'Du\u031b\u0323\u202E a\u0301n\u0007\uD800' }],
      meetings: [
        {
          meetingId: 'm-prev-bad',
          title: PROJECT_ID_LOWER,
          startedAt: 'not-a-date',
          matchedScopes: [{ kind: 'project', targetId: PROJECT_ID_LOWER, label: 'Du\u031b\u0323\u202E a\u0301n\u0007\uD800' }],
          decisions: [],
          openItems: [
            {
              id: 'item-hidden',
              title: 'Hidden task',
              who: '',
              whoUserId: null,
              assigneeSeat: null,
              when: '',
              whenDate: null,
              assigned: true,
              taskStatus: null,
              due: 'bad-due-date',
              taskHidden: true,
            },
          ],
        },
      ],
      hasMore: false,
      totalDecisions: 0,
      totalOpenItems: 0,
    };

    mockState.client.setQueryData(historyKeyOf('m-empty-copy'), emptyCopyHistory);

    const view = mount(<MeetingContextHistory slug="org-a" meetingId="m-empty-copy" isRecorder={false} />, 'vi');
    await view.render();

    const text = view.container.textContent;
    expect(text).toContain(viMessages.meetings.contextHistory.title);
    expect(text).toContain('Dự án: Dự án');
    expect(text).not.toContain('Invalid Date');
    expect(text).not.toContain('NaN');
    expect(text).not.toContain('\u202E');
    expect(text).not.toContain('\u0007');
    expect(text).not.toContain('\uD800');

    const copyBtn = view.container.querySelector('[data-testid="context-history-copy"]')!;
    expect(copyBtn.disabled).toBe(true);
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).not.toHaveBeenCalled();
  });
});
