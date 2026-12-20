// SPDX-License-Identifier: AGPL-3.0-only
// The week's meeting load on the meetings page (#4770, #10663): the member table with the total, the recurring series that may be worth trimming with each reason in words, shown to an owner or an admin only,
// member names from the org's members, titles as plain text, Vietnamese words for everything, plus hardening regressions for numeric sanitization, cross-org/week stale placeholder isolation, bounded weeksBack
// parsing, unique ARIA heading IDs, 44 px mobile touch targets, aria-busy, and synchronous copy-click locking.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOAD_WEEKS_BACK_MAX, type LoadWeek } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  loadCalls: [] as Array<{ weeksBack: number }>,
  loadHandler: null as null | ((input: { weeksBack: number }) => Promise<LoadWeek>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const key = opts && 'input' in opts ? [...path, { input: opts.input }] : path;
            return {
              queryKey: key,
              queryFn: () => {
                if (route === 'meetings.load.week') {
                  const input = (opts?.input ?? { weeksBack: 0 }) as { weeksBack: number };
                  mockState.loadCalls.push(input);
                  if (mockState.loadHandler) return mockState.loadHandler(input);
                }
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingLoad, parseWeeksBack, safeMinutes, safeNonNegativeInt } = await import('../src/components/meeting-load.tsx');

const LAN = '00000000-0000-4000-8000-00000000000a';
const HUNG = '00000000-0000-4000-8000-00000000000b';
const STRANGER = '00000000-0000-4000-8000-00000000000c';
const LATEST = '00000000-0000-4000-8000-0000000000d1';
const LATEST_B = '00000000-0000-4000-8000-0000000000d2';
const SERIES = '00000000-0000-4000-8000-0000000000e1';
const SERIES_B = '00000000-0000-4000-8000-0000000000e2';

const WEEK: LoadWeek = {
  weeksBack: 0,
  weekStart: '2026-11-23',
  weekEnd: '2026-11-29',
  meetings: 3,
  personMinutes: 255,
  members: [
    { userId: LAN, meetings: 3, minutes: 150 },
    { userId: HUNG, meetings: 2, minutes: 90 },
    { userId: STRANGER, meetings: 1, minutes: 15 },
  ],
  series: [
    {
      seriesId: SERIES,
      latestMeetingId: LATEST,
      title: 'Họp giao ban tuần',
      meetings: 5,
      averageMinutes: 45,
      soloMeetings: 3,
      withMinutes: 1,
      openItems: [4, 3],
      signals: ['few_people', 'no_minutes', 'items_piling'],
    },
  ],
  seriesCut: false,
};
const MEMBERS = [
  { userId: LAN, displayName: 'Lan', email: 'lan@example.com' },
  { userId: HUNG, displayName: null, email: 'hung@example.com' },
];

const loadKeyOf = (slug: string, weeksBack = 0) =>
  ['meetings', 'load', 'week', { input: { weeksBack } }, { orgSlug: slug }] as const;

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'en') =>
  renderToStaticMarkup(
    <QueryClientProvider client={mockState.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const show = (
  data: LoadWeek | null,
  role: 'owner' | 'admin' | 'member' | 'viewer' | null = 'owner',
  locale: 'en' | 'vi' = 'en',
  slug = 'acme',
) => {
  if (role) mockState.client.setQueryData(['org', 'get'], { role, members: MEMBERS });
  if (data) mockState.client.setQueryData(loadKeyOf(slug, data.weeksBack), data);
  return wrap(<MeetingLoad slug={slug} />, locale);
};
// The text of a piece of markup, by a scan (no pattern is used to strip tags): everything outside a tag.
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
const cells = (html: string, row: string) =>
  [...html.matchAll(new RegExp(`<tr[^>]*data-testid="${row}"[^>]*>((?:(?!</tr>).)*)</tr>`, 'g'))].map((m) =>
    [...(m[1] ?? '').matchAll(/<t[hd][^>]*>((?:(?!<\/t[hd]>).)*)<\/t[hd]>/g)].map((c) => textOf(c[1] ?? '')),
  );

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected select node to update');
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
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

beforeEach(() => {
  mockState.client.clear();
  mockState.loadCalls.length = 0;
  mockState.loadHandler = null;
});

describe('who sees it', () => {
  it('shows the card to an owner and to an admin', () => {
    expect(show(WEEK, 'owner')).toContain('data-testid="meeting-load"');
    mockState.client.clear();
    expect(show(WEEK, 'admin')).toContain('data-testid="meeting-load"');
  });

  it('shows nothing to a member or a viewer, even with the answer in the cache, and nothing before the answer is read', () => {
    expect(show(WEEK, 'member')).toBe('');
    mockState.client.clear();
    expect(show(WEEK, 'viewer')).toBe('');
    mockState.client.clear();
    expect(show(null, 'owner')).toBe('');
    mockState.client.clear();
    expect(show(WEEK, null)).toBe('');
  });
});

describe('the week', () => {
  it('lists each member with the meetings and the time, then the total of the team', () => {
    const html = show(WEEK);
    expect(textOf(html.slice(html.indexOf('data-testid="load-range"')))).toContain('From 2026-11-23 to 2026-11-29');
    expect(cells(html, 'load-member-row')).toEqual([
      ['Lan', '3', '2 h 30 min'],
      ['hung@example.com', '2', '1 h 30 min'],
      ['A member', '1', '15 min'],
    ]);
    expect(cells(html, 'load-total')).toEqual([['Whole team (everyone added up)', '3', '4 h 15 min']]);
    expect(html).toContain(en.meetings.load.basis);
  });

  it('says so when no meeting with a length is read that week', () => {
    const html = show({ ...WEEK, meetings: 0, personMinutes: 0, members: [] });
    expect(html).toContain('data-testid="load-empty"');
    expect(html).toContain(en.meetings.load.noMembers);
    expect(html).not.toContain('data-testid="load-members"');
  });

  it('offers this week, last week and the weeks before up to twelve back', () => {
    const html = show(WEEK);
    expect(html).toContain(`>${en.meetings.load.thisWeek}</option>`);
    expect(html).toContain(`>${en.meetings.load.lastWeek}</option>`);
    expect(html).toContain('>12 weeks ago</option>');
    expect(html).not.toContain('>13 weeks ago</option>');
  });
});

describe('the recurring meetings that may be worth trimming', () => {
  it('names the series by its latest meeting, links to it and gives each reason in words', () => {
    const html = show(WEEK);
    expect(html).toContain('data-testid="load-series"');
    expect(html).toContain(`href="/acme/meetings/${LATEST}"`);
    const text = textOf(html);
    expect(text).toContain('Họp giao ban tuần');
    expect(text).toContain('5 meetings, 45 min on average');
    expect(text).toContain('3 of 5 private meetings had only the recorder in them, nobody added.');
    expect(text).toContain('Only 1 of 5 meetings have published minutes.');
    expect(text).toContain('Open items are piling up: 4 after the latest meeting and 3 after the one before.');
    expect(text).toContain(en.meetings.load.trim.hint.replace('{weeks, number}', '8').replace('{min, number}', '3'));
  });

  it('says so when no series is worth a look, and when the list was cut', () => {
    expect(show({ ...WEEK, series: [] })).toContain(en.meetings.load.trim.none);
    mockState.client.clear();
    expect(show({ ...WEEK, seriesCut: true })).toContain(en.meetings.load.trim.cut);
    // A read that hit its cap says the figures may be short, and says nothing otherwise (#7420).
    mockState.client.clear();
    expect(show({ ...WEEK, readCut: true })).toContain(en.meetings.load.trim.readCut);
    mockState.client.clear();
    expect(show(WEEK)).not.toContain(en.meetings.load.trim.readCut);
  });

  it('writes a title as plain text, never as markup', () => {
    const [first] = WEEK.series;
    if (!first) throw new Error('fixture');
    const html = show({ ...WEEK, series: [{ ...first, title: '<img src=x onerror=alert(1)> & <b>họp</b>' }] });
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &lt;b&gt;họp&lt;/b&gt;');
  });
});

describe('Vietnamese', () => {
  it('has words for everything it shows, with the same keys as English', () => {
    const html = show(WEEK, 'owner', 'vi');
    expect(html).toContain(viMessages.meetings.load.title);
    expect(html).toContain(viMessages.meetings.load.member);
    expect(html).toContain(viMessages.meetings.load.trim.title);
    expect(textOf(html)).toContain('Lan');
    expect(textOf(html)).toContain('2 giờ 30 phút');
    expect(textOf(html)).toContain('3 trong 5 cuộc họp riêng chỉ có người ghi, chưa thêm ai.');
    const keys = (o: object): string[] =>
      Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' && v !== null ? keys(v).map((s) => `${k}.${s}`) : [k]));
    expect(keys(viMessages.meetings.load).sort()).toEqual(keys(en.meetings.load).sort());
    expect(viMessages.meetings.tools.load).toBeTruthy();
  });
});

describe('MeetingLoad hardening helpers & SSR invariants (#10663)', () => {
  it('clamps duration and signal counts to finite non-negative integers with 0 fallback', () => {
    expect(safeNonNegativeInt(0)).toBe(0);
    expect(Object.is(safeNonNegativeInt(-0), 0)).toBe(true);
    expect(safeNonNegativeInt(5)).toBe(5);
    expect(safeNonNegativeInt(45.9)).toBe(45);
    expect(safeNonNegativeInt(0.9)).toBe(0);
    expect(safeNonNegativeInt(-12)).toBe(0);
    expect(safeNonNegativeInt(Number.NaN)).toBe(0);
    expect(safeNonNegativeInt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeNonNegativeInt(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(safeNonNegativeInt(Number.MAX_SAFE_INTEGER + 1000)).toBe(Number.MAX_SAFE_INTEGER);
    expect(safeNonNegativeInt('12')).toBe(0);
    expect(safeNonNegativeInt(null)).toBe(0);
    expect(safeNonNegativeInt(undefined)).toBe(0);

    expect(safeMinutes(150)).toBe(150);
    expect(safeMinutes(45.8)).toBe(45);
    expect(safeMinutes(-30)).toBe(0);
    expect(Object.is(safeMinutes(-0), 0)).toBe(true);
    expect(safeMinutes(Number.NaN)).toBe(0);
    expect(safeMinutes(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeMinutes(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('parses weeksBack strictly as an integer in [0, LOAD_WEEKS_BACK_MAX]', () => {
    expect(parseWeeksBack('0')).toBe(0);
    expect(parseWeeksBack('1')).toBe(1);
    expect(parseWeeksBack(' 3 ')).toBe(3);
    expect(parseWeeksBack(String(LOAD_WEEKS_BACK_MAX))).toBe(LOAD_WEEKS_BACK_MAX);

    expect(parseWeeksBack('')).toBeNull();
    expect(parseWeeksBack('   ')).toBeNull();
    expect(parseWeeksBack('-1')).toBeNull();
    expect(parseWeeksBack('-0')).toBeNull();
    expect(parseWeeksBack('+1')).toBeNull();
    expect(parseWeeksBack('01')).toBeNull();
    expect(parseWeeksBack('1.5')).toBeNull();
    expect(parseWeeksBack('1e1')).toBeNull();
    expect(parseWeeksBack('NaN')).toBeNull();
    expect(parseWeeksBack('Infinity')).toBeNull();
    expect(parseWeeksBack('-Infinity')).toBeNull();
    expect(parseWeeksBack('abc')).toBeNull();
    expect(parseWeeksBack('2abc')).toBeNull();
    expect(parseWeeksBack(String(LOAD_WEEKS_BACK_MAX + 1))).toBeNull();
    expect(parseWeeksBack('999')).toBeNull();
    expect(parseWeeksBack(null)).toBeNull();
    expect(parseWeeksBack(undefined)).toBeNull();
    expect(parseWeeksBack(2)).toBeNull();
  });

  it('never renders NaN, Infinity, negative, or fractional values on malformed durations and signal counts', () => {
    const [first] = WEEK.series;
    if (!first) throw new Error('fixture');
    const malformed: LoadWeek = {
      ...WEEK,
      meetings: Number.NaN,
      personMinutes: Number.POSITIVE_INFINITY,
      members: [
        { userId: LAN, meetings: -4, minutes: Number.NaN },
        { userId: HUNG, meetings: 2.9, minutes: 90.7 },
        { userId: STRANGER, meetings: Number.POSITIVE_INFINITY, minutes: -15 },
      ],
      series: [
        {
          ...first,
          meetings: Number.NaN,
          averageMinutes: 45.8,
          soloMeetings: -2,
          withMinutes: Number.POSITIVE_INFINITY,
          openItems: [Number.NaN, -3],
          signals: ['few_people', 'no_minutes', 'items_piling'],
        },
      ],
    };
    const html = show(malformed);
    const text = textOf(html);
    const tableAndTrimText = text.slice(text.indexOf('Member'));
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
    expect(tableAndTrimText).not.toContain('-4');
    expect(tableAndTrimText).not.toContain('-15');
    expect(tableAndTrimText).not.toContain('-2');
    expect(tableAndTrimText).not.toContain('-3');
    expect(tableAndTrimText).not.toContain('45.8');
    expect(tableAndTrimText).not.toContain('90.7');
    expect(tableAndTrimText).not.toContain('2.9');
    expect(cells(html, 'load-member-row')).toEqual([
      ['hung@example.com', '2', '1 h 30 min'],
      ['A member', '0', '0 min'],
      ['Lan', '0', '0 min'],
    ]);
    expect(cells(html, 'load-total')).toEqual([['Whole team (everyone added up)', '0', '0 min']]);
    expect(text).toContain('0 meetings, 45 min on average');
    expect(text).toContain('0 of 0 private meetings had only the recorder in them, nobody added.');
    expect(text).toContain('Only 0 of 0 meetings have published minutes.');
    expect(text).toContain('Open items are piling up: 0 after the latest meeting and 0 after the one before.');
  });

  it('generates unique ARIA heading IDs via useId(), sets 44 px phone target on NativeSelect, and exposes aria-busy', () => {
    mockState.client.setQueryData(['org', 'get'], { role: 'owner', members: MEMBERS });
    mockState.client.setQueryData(loadKeyOf('acme', 0), WEEK);
    const html = wrap(
      <>
        <MeetingLoad slug="acme" />
        <MeetingLoad slug="acme" />
      </>,
    );
    const labelledByMatches = [...html.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1] ?? '');
    const h3IdMatches = [...html.matchAll(/<h3[^>]*id="([^"]+)"/g)].map((m) => m[1] ?? '');
    expect(labelledByMatches).toHaveLength(2);
    expect(h3IdMatches).toEqual(labelledByMatches);
    expect(new Set(h3IdMatches).size).toBe(2);
    for (const id of h3IdMatches) {
      expect(id).not.toBe('meeting-load-trim');
      expect(id.length).toBeGreaterThan('meeting-load-trim'.length);
    }

    const wrapperTag = (html.match(/<div[^>]*data-slot="native-select-wrapper"[^>]*>/g) ?? [])[0] ?? '';
    const selectTag = (html.match(/<select[^>]*data-slot="native-select"[^>]*>/g) ?? [])[0] ?? '';
    expect(wrapperTag).toContain('max-md:min-h-11');
    expect(selectTag).toContain('max-md:min-h-11');

    const cardTag = (html.match(/<div[^>]*data-testid="meeting-load"[^>]*>/g) ?? [])[0] ?? '';
    expect(cardTag).toContain('aria-busy="false"');
  });
});

describe('MeetingLoad mounted DOM regressions (#10663)', () => {
  const domHarness = createScopedDomHarness(() => {
    mockState.client.clear();
    mockState.loadCalls.length = 0;
    mockState.loadHandler = null;
  });
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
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
                <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                  {nextNode}
                </IntlProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
          await flushMicrotasks();
        });
      },
    };
  }

  it('guards weeksBack parsing, resets copy on sort/week change, sets aria-busy, and disables copying during placeholderData', async () => {
    const copiedPayloads: string[] = [];
    const writeText = vi.fn(async (value: string) => {
      copiedPayloads.push(value);
    });
    stubClipboard(writeText);

    const week1Deferred = createDeferred<LoadWeek>();
    const week1: LoadWeek = {
      ...WEEK,
      weeksBack: 1,
      weekStart: '2026-11-16',
      weekEnd: '2026-11-22',
      meetings: 1,
      personMinutes: 45,
      members: [{ userId: LAN, meetings: 1, minutes: 45 }],
      series: [],
    };
    mockState.client.setQueryData(['org', 'get'], { role: 'owner', members: MEMBERS });
    mockState.client.setQueryData(loadKeyOf('acme', 0), WEEK);
    mockState.loadHandler = ({ weeksBack }) => {
      if (weeksBack === 0) return Promise.resolve(WEEK);
      if (weeksBack === 1) return week1Deferred.promise;
      return Promise.reject(new Error(`unexpected weeksBack: ${String(weeksBack)}`));
    };

    const view = mount(<MeetingLoad slug="acme" />);
    await view.render();

    const card = () => view.container.querySelector('[data-testid="meeting-load"]')!;
    const select = () => view.container.querySelector('select[data-slot="native-select"]')!;
    const copyBtn = () => view.container.querySelector('[data-testid="load-copy-summary"]')!;
    const copyStatus = () => view.container.querySelector('[data-testid="load-copy-status"]')?.textContent ?? '';
    const meetingsSortBtn = () => view.container.querySelector('[data-testid="load-sort-meetings"]')!;

    expect(card().getAttribute('aria-busy')).toBe('false');
    expect(select().className).toContain('max-md:min-h-11');
    expect(copyBtn().disabled).toBe(false);

    // Copy week 0 summary -> copied status appears.
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copyStatus()).toBe(en.meetings.load.copiedSummaryStatus);

    // Changing sortBy clears copy feedback without refetching.
    await act(async () => {
      clickNode(meetingsSortBtn());
      await flushMicrotasks();
    });
    expect(copyStatus()).toBe('');
    expect(mockState.loadCalls).toEqual([]);

    // Copy again, then send invalid weeksBack values: all are ignored and copy feedback stays intact.
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(copyStatus()).toBe(en.meetings.load.copiedSummaryStatus);

    for (const bad of ['NaN', '-1', String(LOAD_WEEKS_BACK_MAX + 1), '1.5', 'abc']) {
      await act(async () => {
        setSelectValue(select(), bad);
        await flushMicrotasks();
      });
    }
    expect(mockState.loadCalls).toEqual([]);
    expect(copyStatus()).toBe(en.meetings.load.copiedSummaryStatus);

    // Valid switch to weeksBack = 1: resets copy feedback, marks card aria-busy, and disables copying placeholderData.
    await act(async () => {
      setSelectValue(select(), '1');
      await flushMicrotasks();
    });
    expect(mockState.loadCalls).toEqual([{ weeksBack: 1 }]);
    expect(copyStatus()).toBe('');
    expect(card().getAttribute('aria-busy')).toBe('true');
    expect(copyBtn().disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="load-range"]')?.textContent).toContain('2026-11-23');

    // Attempting to click copy while placeholderData is active does not copy stale week 0 data.
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);

    // Resolve week 1: aria-busy clears, week 1 renders, and copy copies week 1's summary.
    await act(async () => {
      week1Deferred.resolve(week1);
      await flushMicrotasks();
    });
    expect(card().getAttribute('aria-busy')).toBe('false');
    expect(copyBtn().disabled).toBe(false);
    expect(view.container.querySelector('[data-testid="load-range"]')?.textContent).toContain('2026-11-16');

    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(3);
    expect(copiedPayloads[2]).toContain('2026-11-16');
    expect(copiedPayloads[2]).not.toContain('2026-11-23');
  });

  it('clears stale copy status and disables copying when a refetch fails with load.isError', async () => {
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    mockState.client.setQueryData(['org', 'get'], { role: 'owner', members: MEMBERS });
    mockState.client.setQueryData(loadKeyOf('acme', 0), WEEK);
    mockState.loadHandler = () => Promise.reject(new Error('load refetch failed'));

    const view = mount(<MeetingLoad slug="acme" />);
    await view.render();

    const copyBtn = () => view.container.querySelector('[data-testid="load-copy-summary"]')!;
    const copyStatus = () => view.container.querySelector('[data-testid="load-copy-status"]')?.textContent ?? '';

    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copyStatus()).toBe(en.meetings.load.copiedSummaryStatus);

    // Trigger refetch failure while previous data remains rendered -> error shown, copy cleared & disabled.
    await act(async () => {
      await mockState.client.invalidateQueries({ queryKey: ['meetings', 'load', 'week'] });
      await flushMicrotasks();
    });
    expect(view.container.textContent).toContain('load refetch failed');
    expect(copyStatus()).toBe('');
    expect(copyBtn().disabled).toBe(true);

    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it('isolates state and never leaks Org A placeholderData, week, sort, or copy state into Org B on slug switch', async () => {
    const orgACopy = createDeferred<void>();
    const writeText = vi.fn(() => orgACopy.promise);
    stubClipboard(writeText);

    const orgAWeek2: LoadWeek = {
      ...WEEK,
      weeksBack: 2,
      weekStart: '2026-11-09',
      weekEnd: '2026-11-15',
      series: [
        {
          ...WEEK.series[0]!,
          title: 'Org A Private Series',
        },
      ],
    };
    const orgBWeek0: LoadWeek = {
      ...WEEK,
      weeksBack: 0,
      weekStart: '2026-12-07',
      weekEnd: '2026-12-13',
      series: [
        {
          ...WEEK.series[0]!,
          seriesId: SERIES_B,
          latestMeetingId: LATEST_B,
          title: 'Org B Fresh Series',
        },
      ],
    };
    const orgBDeferred = createDeferred<LoadWeek>();
    const orgBCalls: Array<{ weeksBack: number }> = [];
    let activeOrg: 'org-a' | 'org-b' = 'org-a';

    mockState.client.setQueryData(['org', 'get'], { role: 'owner', members: MEMBERS });
    mockState.client.setQueryData(loadKeyOf('org-a', 0), WEEK);
    mockState.loadHandler = (input) => {
      if (activeOrg === 'org-b') {
        orgBCalls.push(input);
        return orgBDeferred.promise;
      }
      if (input.weeksBack === 2) return Promise.resolve(orgAWeek2);
      return Promise.resolve(WEEK);
    };

    const view = mount(<MeetingLoad slug="org-a" />);
    await view.render();

    // Mutate week, sort, and start an in-flight copy inside org-a.
    await act(async () => {
      setSelectValue(view.container.querySelector('select[data-slot="native-select"]'), '2');
      await flushMicrotasks();
    });
    expect(view.container.textContent).toContain('Org A Private Series');

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="load-sort-meetings"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="load-sort-meetings"]')?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="load-copy-summary"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);

    // Switch to org-b WITHOUT clearing queryClient while org-b's fetch is still pending.
    activeOrg = 'org-b';
    await view.render(<MeetingLoad slug="org-b" />);

    expect(view.container.querySelector('[data-testid="meeting-load"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Org A Private Series');
    expect(view.container.textContent).not.toContain('2026-11-09');
    expect(orgBCalls).toEqual([{ weeksBack: 0 }]);

    // Settling org-a's in-flight copy after switching orgs must not leak feedback into org-b.
    await act(async () => {
      orgACopy.resolve();
      await flushMicrotasks();
    });

    // Resolve org-b week 0: clean default state (weeksBack 0, sort minutes, idle copy, org-b links).
    await act(async () => {
      orgBDeferred.resolve(orgBWeek0);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-load"]')).not.toBeNull();
    expect(view.container.textContent).toContain('Org B Fresh Series');
    expect(view.container.textContent).not.toContain('Org A Private Series');
    expect(view.container.querySelector('select[data-slot="native-select"]')?.value).toBe('0');
    expect(view.container.querySelector('[data-testid="load-sort-minutes"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="load-sort-meetings"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(view.container.querySelector('[data-testid="load-copy-status"]')?.textContent ?? '').toBe('');
    expect(view.container.querySelector('a')?.getAttribute('href')).toBe(`/org-b/meetings/${LATEST_B}`);
  });

  it('synchronously locks rapid copy clicks and releases cleanly on settle, reset, and unmount', async () => {
    vi.useFakeTimers();
    const firstCopy = createDeferred<void>();
    const secondCopy = createDeferred<void>();
    const thirdCopy = createDeferred<void>();
    const fourthCopy = createDeferred<void>();
    let idx = 0;
    const writeText = vi.fn(() => {
      idx += 1;
      if (idx === 1) return firstCopy.promise;
      if (idx === 2) return secondCopy.promise;
      if (idx === 3) return thirdCopy.promise;
      return fourthCopy.promise;
    });
    stubClipboard(writeText);

    mockState.client.setQueryData(['org', 'get'], { role: 'owner', members: MEMBERS });
    mockState.client.setQueryData(loadKeyOf('acme', 0), WEEK);

    const view = mount(<MeetingLoad slug="acme" />);
    await view.render();

    const copyBtn = () => view.container.querySelector('[data-testid="load-copy-summary"]')!;
    const copyStatus = () => view.container.querySelector('[data-testid="load-copy-status"]')?.textContent ?? '';

    // Synchronous double-click in one turn triggers strictly one clipboard write.
    await act(async () => {
      clickNode(copyBtn());
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);

    // Another click while copy 1 is still pending is still blocked.
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);

    // Settling copy 1 unlocks the ref and shows copied feedback.
    await act(async () => {
      firstCopy.resolve();
      await flushMicrotasks();
    });
    expect(copyStatus()).toBe(en.meetings.load.copiedSummaryStatus);

    // Start copy 2 (pending), reset via sort switch, then start copy 3 before copy 2 settles.
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="load-sort-meetings"]'));
      await flushMicrotasks();
    });
    expect(copyStatus()).toBe('');

    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(3);

    // Stale copy 2 settling must neither set feedback nor unlock copy 3's in-flight lock.
    await act(async () => {
      secondCopy.resolve();
      await flushMicrotasks();
    });
    expect(copyStatus()).toBe('');
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(3);

    // Settling copy 3 updates status and releases the lock.
    await act(async () => {
      thirdCopy.resolve();
      await flushMicrotasks();
    });
    expect(copyStatus()).toBe(en.meetings.load.copiedSummaryStatus);

    // Start copy 4 and unmount before it settles: zero warnings when copy 4 settles and timers elapse.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await act(async () => {
        clickNode(copyBtn());
        await flushMicrotasks();
      });
      expect(writeText).toHaveBeenCalledTimes(4);
      await act(async () => {
        view.root.unmount();
      });
      await act(async () => {
        fourthCopy.resolve();
        await flushMicrotasks();
        vi.advanceTimersByTime(5000);
      });
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
