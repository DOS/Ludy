// SPDX-License-Identifier: AGPL-3.0-only
// Hardening suite for MeetingTrackerHits and TrackersWeek (#11523): org-switch state reset and mutation fencing,
// nested oRPC error-code mapping, Unicode/NFC term validation and BiDi display scrubbing, bounded week/timestamp inputs,
// list/week error recovery with single-flight retry, unique useId() ARIA bindings, and 44px mobile targets.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRACKER_WEEKS_BACK_MAX, type TrackerHits, type TrackerTerms, type TrackerWeek } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '00000000-0000-4000-8000-000000001521';
const M2 = '00000000-0000-4000-8000-000000001522';
const T1 = '00000000-0000-4000-8000-000000002521';
const T2 = '00000000-0000-4000-8000-000000002522';

type Input = Record<string, unknown>;

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  calls: [] as Array<{ route: string; input: Input }>,
  queryCalls: [] as Array<{ route: string; input: Input | undefined }>,
  handlers: {} as Record<string, (input: Input) => Promise<unknown>>,
  queryHandlers: {} as Record<string, (input: Input | undefined) => Promise<unknown>>,
  invalidatedKeys: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } } });
  const origInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    state.invalidatedKeys.push(JSON.stringify(filters?.queryKey));
    return origInvalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const route = path.join('.');
        if (prop === 'queryOptions') {
          return (opts?: { input?: Input }) => {
            const key = opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                state.queryCalls.push({ route, input: opts?.input });
                if (state.queryHandlers[route]) {
                  return state.queryHandlers[route](opts?.input);
                }
                const cached = qc.getQueryData(key);
                return cached !== undefined ? Promise.resolve(cached) : Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Input = {}) => {
            state.calls.push({ route, input });
            if (state.handlers[route]) return state.handlers[route](input);
            return {};
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: qc,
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

const {
  MeetingTrackerHits,
  TrackersWeek,
  clampWeeksBack,
  refusalOf,
  sanitizeTrackerText,
  trackerTermToAdd,
  validHitSeconds,
} = await import('../src/components/meeting-trackers.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInto(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function selectValue(node: FakeDomNode, value: string): void {
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function selectedOptionValue(node: FakeDomNode | null): string | undefined {
  if (!node) return undefined;
  return node.options.find((o) => o.selected)?.value;
}

function click(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submit(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function toggleCheckbox(node: FakeDomNode, checked: boolean): void {
  node.checked = checked;
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const callsTo = (route: string) => state.calls.filter((c) => c.route === route).map((c) => c.input);

const SAMPLE_WEEK: TrackerWeek = {
  weekStart: '2026-12-07',
  weekEnd: '2026-12-13',
  tracked: 2,
  meetings: 2,
  cut: false,
  terms: [
    { id: T1, term: 'giá', count: 4, meetings: [{ meetingId: M1, title: 'Họp bán hàng', count: 4 }], moreMeetings: 0 },
    { id: T2, term: 'Đại Việt', count: 2, meetings: [{ meetingId: M2, title: 'Họp đối tác', count: 2 }], moreMeetings: 0 },
  ],
};

const SAMPLE_TERMS: TrackerTerms = {
  terms: [
    { id: T1, term: 'giá' },
    { id: T2, term: 'Đại Việt' },
  ],
};

function seedWeekCache(opts?: {
  role?: 'owner' | 'admin' | 'member';
  week?: TrackerWeek;
  terms?: TrackerTerms;
  alertOn?: boolean;
  weeksBack?: number;
}): void {
  const role = opts?.role ?? 'owner';
  const weeksBack = opts?.weeksBack ?? 0;
  state.client.setQueryData(['org', 'get'], { role, members: [] });
  state.client.setQueryData(['meetings', 'tracker', 'week', { weeksBack }], opts?.week ?? SAMPLE_WEEK);
  state.client.setQueryData(['meetings', 'tracker', 'list'], opts?.terms ?? SAMPLE_TERMS);
  state.client.setQueryData(['meetings', 'tracker', 'alertGet'], { on: opts?.alertOn ?? false });
}

describe('meeting-trackers pure helpers (#11523)', () => {
  it('maps both top-level error.code and nested error.data.code safely in refusalOf', () => {
    expect(refusalOf({ code: 'TRACKER_TERM_TAKEN' })).toBe('TRACKER_TERM_TAKEN');
    expect(refusalOf({ code: 'TRACKER_MAX' })).toBe('TRACKER_MAX');
    expect(refusalOf({ code: 'TRACKER_TERM_NOT_FOUND' })).toBe('TRACKER_TERM_NOT_FOUND');

    expect(refusalOf({ data: { code: 'TRACKER_TERM_TAKEN' } })).toBe('TRACKER_TERM_TAKEN');
    expect(refusalOf({ code: 'CONFLICT', data: { code: 'TRACKER_TERM_TAKEN' } })).toBe('TRACKER_TERM_TAKEN');
    expect(refusalOf({ code: 'BAD_REQUEST', data: { code: 'TRACKER_MAX' } })).toBe('TRACKER_MAX');
    expect(refusalOf({ code: 'NOT_FOUND', data: { code: 'TRACKER_TERM_NOT_FOUND' } })).toBe('TRACKER_TERM_NOT_FOUND');

    expect(refusalOf(null)).toBeNull();
    expect(refusalOf(undefined)).toBeNull();
    expect(refusalOf('TRACKER_MAX')).toBeNull();
    expect(refusalOf({ code: 'UNKNOWN', data: { code: 'OTHER' } })).toBeNull();

    const throwingTop = {
      get code() {
        throw new Error('boom');
      },
      data: { code: 'TRACKER_MAX' },
    };
    expect(refusalOf(throwingTop)).toBe('TRACKER_MAX');

    const throwingAll = {
      get code() {
        throw new Error('boom');
      },
      get data() {
        throw new Error('boom');
      },
    };
    expect(refusalOf(throwingAll)).toBeNull();
  });

  it('hardens trackerTermToAdd and sanitizeTrackerText for controls, BiDi, fillers, NFC, and 40 code points', () => {
    for (const invisible of [
      '',
      '   ',
      '\u200B',
      '\u202E',
      '\u202E\u2066\u2069',
      '\u3164',
      '\u2800 \u115F\u1160\uFFA0',
      '\uFEFF\u034F',
      '\u0000\u0007\u001F\u007F',
      '\uD800',
      '\uDC00',
      '\uFE0F',
      '\u{E0001}',
    ]) {
      expect(trackerTermToAdd(invisible)).toBeNull();
      expect(sanitizeTrackerText(invisible)).toBe('');
    }

    // NFD Vietnamese normalizes to NFC before the 40-code-point cap.
    expect(trackerTermToAdd('gia\u0301')).toBe('giá');
    expect(trackerTermToAdd('Vie\u0323\u0302t Nam')).toBe('Việt Nam');
    expect(trackerTermToAdd('a\u0301'.repeat(40))).toBe('á'.repeat(40));
    expect(trackerTermToAdd('a\u0301'.repeat(41))).toBeNull();

    // Preserves 40-emoji count, ZWJ emoji sequences, subdivision flags, and plain-text characters while stripping BiDi/controls/fillers and rogue tag chars.
    expect(trackerTermToAdd('😀'.repeat(40))).toBe('😀'.repeat(40));
    expect(trackerTermToAdd('😀'.repeat(41))).toBeNull();
    expect(trackerTermToAdd('\u202Egiá\u200B  hợp\nđồng\u3164')).toBe('giá hợp đồng');
    expect(sanitizeTrackerText('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>');
    expect(sanitizeTrackerText('Họp 👨\u200D👩\u200D👧 và 🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}')).toBe(
      'Họp 👨\u200D👩\u200D👧 và 🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
    );
    expect(sanitizeTrackerText('a\u200Db \u{E0061}\u{E0062}\u{E007F}')).toBe('ab');
  });

  it('clamps weeksBack to 0..TRACKER_WEEKS_BACK_MAX and filters invalid hit seconds', () => {
    expect(clampWeeksBack(0)).toBe(0);
    expect(clampWeeksBack('3')).toBe(3);
    expect(clampWeeksBack(TRACKER_WEEKS_BACK_MAX)).toBe(TRACKER_WEEKS_BACK_MAX);
    expect(clampWeeksBack(TRACKER_WEEKS_BACK_MAX + 5)).toBe(TRACKER_WEEKS_BACK_MAX);
    expect(clampWeeksBack('999')).toBe(TRACKER_WEEKS_BACK_MAX);
    expect(clampWeeksBack(-4)).toBe(0);
    expect(clampWeeksBack('-1')).toBe(0);
    expect(clampWeeksBack(3.9)).toBe(3);
    expect(clampWeeksBack(Number.NaN)).toBe(0);
    expect(clampWeeksBack(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampWeeksBack(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampWeeksBack('not-a-number')).toBe(0);
    expect(clampWeeksBack('')).toBe(0);
    expect(clampWeeksBack(null)).toBe(0);

    expect(validHitSeconds([12, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 0, 12, '5' as unknown as number])).toEqual([
      12, 0, 0, 12,
    ]);
    expect(Object.is(validHitSeconds([-0])[0], 0)).toBe(true);
    expect(validHitSeconds(null)).toEqual([]);
  });
});

describe('MeetingTrackerHits and TrackersWeek DOM hardening (#11523)', () => {
  const harness = createScopedDomHarness();
  let origNavigator: PropertyDescriptor | undefined;

  beforeEach(() => {
    state.client.clear();
    state.calls = [];
    state.queryCalls = [];
    state.handlers = {};
    state.queryHandlers = {};
    state.invalidatedKeys = [];
    origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  });

  afterEach(async () => {
    if (origNavigator) {
      Object.defineProperty(globalThis, 'navigator', origNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    await harness.teardownScopedDom();
  });

  async function mountNode(renderFn: () => ReactNode) {
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const rerender = async (node: ReactNode) => {
      await act(async () => {
        root.render(node);
      });
    };
    await rerender(renderFn());
    return { container, rerender, root };
  }

  it('resets weeksBack, filter, copy status, and editor/alert state on org switch and ignores stale completions', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });

    seedWeekCache({ role: 'owner', weeksBack: 0 });
    state.client.setQueryData(['meetings', 'tracker', 'week', { weeksBack: 2 }], SAMPLE_WEEK);

    const addDef = deferred<unknown>();
    const removeDef = deferred<unknown>();
    const alertDef = deferred<unknown>();
    state.handlers['meetings.tracker.add'] = () => addDef.promise;
    state.handlers['meetings.tracker.remove'] = () => removeDef.promise;
    state.handlers['meetings.tracker.alertSet'] = () => alertDef.promise;

    const { container, rerender } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <TrackersWeek slug="org-a" />
        </IntlProvider>
      </QueryClientProvider>
    ));

    // Select week 2, filter terms, copy report, start add, remove, and alert toggle in org-a.
    const weekSelect = container.querySelector('[data-testid="trackers-week-select"]')!;
    await act(async () => {
      selectValue(weekSelect, '2');
    });
    expect(selectedOptionValue(weekSelect)).toBe('2');

    const weekFilter = container.querySelector('[data-testid="trackers-week-filter"]')!;
    await act(async () => {
      typeInto(weekFilter, 'gia');
    });
    expect(weekFilter.value).toBe('gia');

    const copyBtn = container.querySelector('[data-testid="trackers-week-copy"]')!;
    await act(async () => {
      click(copyBtn);
    });
    await settle();
    expect(container.querySelector('[data-testid="trackers-week-copy-status"]')?.textContent).toBe(
      viMessages.meetings.trackers.copiedWeekReportStatus,
    );

    const termInput = container.querySelector('[data-testid="tracker-term-input"]')!;
    expect(container.querySelectorAll('[data-testid="tracker-term-input"]')).toHaveLength(1);
    const form = termInput.closest('form')!;
    await act(async () => {
      typeInto(termInput, 'đối thủ');
    });
    await act(async () => {
      submit(form);
    });
    await settle();
    expect(callsTo('meetings.tracker.add')).toEqual([{ term: 'đối thủ' }]);

    const removeBtn = container.querySelector('[data-testid="tracker-words"]')!.querySelector('button')!;
    await act(async () => {
      click(removeBtn);
    });
    await settle();
    expect(callsTo('meetings.tracker.remove')).toEqual([{ termId: T1 }]);

    const alertInput = container.querySelector('[data-testid="tracker-alert-label"]')!.querySelector('input')!;
    await act(async () => {
      toggleCheckbox(alertInput, true);
    });
    await settle();
    expect(callsTo('meetings.tracker.alertSet')).toEqual([{ on: true, language: 'vi' }]);

    // Switch to org-b while org-a mutations are still in flight.
    state.invalidatedKeys = [];
    state.queryCalls = [];
    await rerender(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <TrackersWeek slug="org-b" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    await settle();

    // Org-b state is reset cleanly without querying org-a's previous weeksBack.
    expect(selectedOptionValue(container.querySelector('[data-testid="trackers-week-select"]'))).toBe('0');
    expect(state.queryCalls.filter((c) => c.route === 'meetings.tracker.week' && c.input?.weeksBack === 2)).toEqual([]);
    expect(container.querySelector('[data-testid="trackers-week-filter"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="trackers-week-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="tracker-term-input"]')?.value).toBe('');

    // Stale org-a completions (both success and error) must be ignored completely.
    addDef.resolve({});
    removeDef.reject({ code: 'NOT_FOUND', data: { code: 'TRACKER_TERM_NOT_FOUND' } });
    alertDef.reject(new Error('stale alert failure'));
    await settle();

    expect(state.invalidatedKeys).toEqual([]);
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="tracker-alert-label"]')?.querySelector('input')?.disabled).toBe(false);
  });

  it('still invalidates same-org cache on save after unmount while ignoring component state updates', async () => {
    seedWeekCache({ role: 'owner' });
    const addDef = deferred<unknown>();
    const alertDef = deferred<unknown>();
    state.handlers['meetings.tracker.add'] = () => addDef.promise;
    state.handlers['meetings.tracker.alertSet'] = () => alertDef.promise;

    const { container, root } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <TrackersWeek slug="org-a" />
        </IntlProvider>
      </QueryClientProvider>
    ));

    const termInput = container.querySelector('[data-testid="tracker-term-input"]')!;
    await act(async () => {
      typeInto(termInput, 'hợp đồng');
    });
    await act(async () => {
      submit(termInput.closest('form')!);
    });
    const alertInput = container.querySelector('[data-testid="tracker-alert-label"]')!.querySelector('input')!;
    await act(async () => {
      toggleCheckbox(alertInput, true);
    });

    state.invalidatedKeys = [];
    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
    addDef.resolve({});
    alertDef.resolve({});
    await settle();

    // Same-org unmount still invalidates READ_ONCE caches so returning within 5 minutes shows the saved state.
    expect(state.invalidatedKeys).toEqual([
      JSON.stringify(['meetings', 'tracker']),
      JSON.stringify(['meetings', 'tracker', 'alertGet']),
    ]);
  });

  it('displays localized Vietnamese alerts for nested oRPC error codes and wires aria-invalid / aria-describedby', async () => {
    seedWeekCache({ role: 'owner' });

    const { container } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <TrackersWeek slug="acme" />
        </IntlProvider>
      </QueryClientProvider>
    ));

    const termInput = container.querySelector('[data-testid="tracker-term-input"]')!;
    const form = termInput.closest('form')!;

    // Invisible-only input marks aria-invalid and blocks submit.
    await act(async () => {
      typeInto(termInput, '\u200B\u202E\u3164');
    });
    expect(termInput.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('[data-testid="tracker-term-add"]')?.disabled).toBe(true);

    // Valid NFD Vietnamese term clears aria-invalid and submits NFC normalized string.
    state.handlers['meetings.tracker.add'] = () => Promise.reject({ code: 'CONFLICT', data: { code: 'TRACKER_TERM_TAKEN' } });
    await act(async () => {
      typeInto(termInput, 'gia\u0301');
    });
    expect(termInput.getAttribute('aria-invalid')).toBeNull();
    await act(async () => {
      submit(form);
    });
    await settle();

    expect(callsTo('meetings.tracker.add')).toEqual([{ term: 'giá' }]);
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert).not.toBeNull();
    expect(alert.textContent).toContain(viMessages.meetings.trackers.errors.TRACKER_TERM_TAKEN);
    expect(termInput.getAttribute('aria-invalid')).toBe('true');
    expect(termInput.getAttribute('aria-describedby')).toContain(alert.id);

    // Nested TRACKER_MAX maps to localized Vietnamese message.
    state.handlers['meetings.tracker.add'] = () => Promise.reject({ code: 'BAD_REQUEST', data: { code: 'TRACKER_MAX' } });
    await act(async () => {
      typeInto(termInput, 'đối thủ');
    });
    await act(async () => {
      submit(form);
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(viMessages.meetings.trackers.errors.TRACKER_MAX);

    // Nested TRACKER_TERM_NOT_FOUND on remove maps to localized Vietnamese message.
    state.handlers['meetings.tracker.remove'] = () => Promise.reject({ code: 'NOT_FOUND', data: { code: 'TRACKER_TERM_NOT_FOUND' } });
    const removeBtn = container.querySelector('[data-testid="tracker-words"]')!.querySelector('button')!;
    await act(async () => {
      click(removeBtn);
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(viMessages.meetings.trackers.errors.TRACKER_TERM_NOT_FOUND);
  });

  it('sanitizes BiDi/control chars in rendered terms/titles and filters invalid hit seconds before clock()/onJump()', async () => {
    const jumped: number[] = [];
    const hitData: TrackerHits = {
      meetingId: M1,
      tracked: 1,
      hits: [
        {
          id: T1,
          term: '\u202Egiá\u200B\u0007',
          count: 2,
          seconds: [-5, Number.NaN, Number.POSITIVE_INFINITY, 12, 65],
          more: false,
        },
      ],
    };
    state.client.setQueryData(['meetings', 'tracker', 'hits', { meetingId: M1 }], hitData);
    state.client.setQueryData(['meetings', 'transcript', 'get', { meetingId: M1 }], {
      meetingId: M1,
      isRecorder: false,
      stage: 'published',
      segments: [],
    });

    const dirtyWeek: TrackerWeek = {
      ...SAMPLE_WEEK,
      terms: [
        {
          id: T1,
          term: '\u202EĐại\u200B Việt',
          count: 1,
          meetings: [{ meetingId: M1, title: 'Họp \u202Ebán\u0007 hàng', count: 1 }],
          moreMeetings: 0,
        },
      ],
    };
    const dirtyTerms: TrackerTerms = {
      terms: [{ id: T1, term: '\u202Egiá\u3164' }],
    };
    seedWeekCache({ role: 'owner', week: dirtyWeek, terms: dirtyTerms });

    const { container } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <div>
            <MeetingTrackerHits meetingId={M1} onJump={(s) => jumped.push(s)} />
            <TrackersWeek slug="acme" />
          </div>
        </IntlProvider>
      </QueryClientProvider>
    ));

    const hitRow = container.querySelector('[data-testid="tracker-hit"]')!;
    expect(hitRow.textContent).toContain('giá');
    expect(hitRow.textContent).not.toMatch(/[\p{Cc}\u202E\u200B\u3164]/u);

    const jumpButtons = hitRow.querySelectorAll('button');
    expect(jumpButtons).toHaveLength(2);
    expect(jumpButtons[0]?.textContent).toBe('0:12');
    expect(jumpButtons[1]?.textContent).toBe('1:05');

    await act(async () => {
      click(jumpButtons[0]!);
      click(jumpButtons[1]!);
    });
    expect(jumped).toEqual([12, 65]);

    const weekCard = container.querySelector('[data-testid="trackers-week"]')!;
    expect(weekCard.textContent).toContain('Đại Việt');
    expect(weekCard.textContent).toContain('Họp bán hàng');
    expect(weekCard.textContent).not.toMatch(/[\p{Cc}\u202E\u200B\u3164]/u);

    const removeBtn = container.querySelector('[data-testid="tracker-words"]')!.querySelector('button')!;
    expect(removeBtn.getAttribute('aria-label')).toBe('Bỏ theo dõi giá');

    // Out-of-range week select value is clamped to TRACKER_WEEKS_BACK_MAX.
    const weekSelect = container.querySelector('[data-testid="trackers-week-select"]')!;
    await act(async () => {
      selectValue(weekSelect, '999');
    });
    expect(selectedOptionValue(weekSelect)).toBe(String(TRACKER_WEEKS_BACK_MAX));
    await act(async () => {
      selectValue(weekSelect, '-7');
    });
    expect(selectedOptionValue(weekSelect)).toBe('0');
  });

  it('surfaces TermEditor list error without 0/20 and TrackersWeek error with fenced single-flight retry', async () => {
    state.client.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    state.client.setQueryData(['meetings', 'tracker', 'alertGet'], { on: false });

    state.client
      .getQueryCache()
      .build(state.client, { queryKey: ['meetings', 'tracker', 'list'] })
      .setState({ data: undefined, error: new Error('list failed'), status: 'error', fetchStatus: 'idle' } as never);
    state.client
      .getQueryCache()
      .build(state.client, { queryKey: ['meetings', 'tracker', 'week', { weeksBack: 0 }] })
      .setState({ data: undefined, error: new Error('week failed'), status: 'error', fetchStatus: 'idle' } as never);

    const listDef = deferred<TrackerTerms>();
    const weekDef = deferred<TrackerWeek>();
    let listFetches = 0;
    let weekFetches = 0;
    state.queryHandlers['meetings.tracker.list'] = () => {
      listFetches += 1;
      return listDef.promise;
    };
    state.queryHandlers['meetings.tracker.week'] = () => {
      weekFetches += 1;
      return weekDef.promise;
    };

    const { container } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <TrackersWeek slug="acme" />
        </IntlProvider>
      </QueryClientProvider>
    ));

    // TermEditor list error shows alert + retry and never shows misleading 0/20.
    const listErrorBox = container.querySelector('[data-testid="tracker-words-error"]')!;
    expect(listErrorBox).not.toBeNull();
    expect(listErrorBox.textContent).toContain('list failed');
    expect(listErrorBox.textContent).not.toContain('0/20');
    expect(listErrorBox.querySelector('[role="alert"]')).not.toBeNull();

    const listRetryBtn = container.querySelector('[data-testid="tracker-list-retry"]')!;
    expect(listRetryBtn.className).toContain('max-md:min-h-11');
    const weekRetryBtn = container.querySelector('[data-testid="trackers-week-retry"]')!;
    expect(weekRetryBtn.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="trackers-week-error"]')?.querySelector('[role="alert"]')?.textContent).toContain('week failed');

    // Rapid double-click on each retry button sends exactly one refetch and keeps the error box mounted (never flashing 0/20).
    listFetches = 0;
    weekFetches = 0;
    await act(async () => {
      click(listRetryBtn);
      click(listRetryBtn);
      click(weekRetryBtn);
      click(weekRetryBtn);
    });
    expect(listFetches).toBe(1);
    expect(weekFetches).toBe(1);
    const pendingListError = container.querySelector('[data-testid="tracker-words-error"]');
    expect(pendingListError).not.toBeNull();
    expect(pendingListError?.textContent).not.toContain('0/20');
    expect(container.querySelectorAll('[data-testid="tracker-list-retry"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="tracker-list-retry"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="trackers-week-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="trackers-week-retry"]')?.disabled).toBe(true);

    // Resolving both retries recovers the editor and week hits.
    listDef.resolve(SAMPLE_TERMS);
    weekDef.resolve(SAMPLE_WEEK);
    await settle();

    expect(container.querySelector('[data-testid="tracker-words-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="tracker-words"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="trackers-week-error"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="trackers-term"]')).toHaveLength(2);
  });

  it('keeps loaded TermEditor terms and form visible when a background list refetch fails', async () => {
    seedWeekCache({ role: 'owner' });
    state.queryHandlers['meetings.tracker.list'] = () => Promise.reject(new Error('refresh failed'));

    const { container } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <TrackersWeek slug="acme" />
        </IntlProvider>
      </QueryClientProvider>
    ));
    await settle();

    expect(container.querySelectorAll('[data-testid="tracker-term-input"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="tracker-words-error"]')?.textContent).toContain('refresh failed');
    expect(container.querySelector('[data-testid="tracker-list-retry"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="tracker-words"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="tracker-term-input"]')).not.toBeNull();
  });

  it('generates unique useId() heading IDs across multiple TermEditor instances and preserves 44px mobile touch targets', async () => {
    seedWeekCache({ role: 'owner' });

    const { container } = await mountNode(() => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <div>
            <TrackersWeek slug="org-one" />
            <TrackersWeek slug="org-two" />
          </div>
        </IntlProvider>
      </QueryClientProvider>
    ));

    const headings = container.querySelectorAll('h3');
    expect(headings).toHaveLength(2);
    const id0 = headings[0]!.id;
    const id1 = headings[1]!.id;
    expect(id0).not.toBe('');
    expect(id1).not.toBe('');
    expect(id0).not.toBe('tracker-words');
    expect(id1).not.toBe('tracker-words');
    expect(id0).not.toBe(id1);

    const labelledSections = container.querySelectorAll('section[aria-labelledby]');
    expect(labelledSections.map((s) => s.getAttribute('aria-labelledby'))).toEqual([id0, id1]);

    // Mobile 44px targets on NativeSelect wrapper/select and interactive controls.
    const select = container.querySelector('[data-testid="trackers-week-select"]')!;
    expect(select.className).toContain('max-md:min-h-11');
    expect(select.parentElement?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="tracker-term-input"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="tracker-term-add"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="tracker-alert-label"]')?.className).toContain('max-md:min-h-11');
  });
});
