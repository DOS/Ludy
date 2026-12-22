// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for the Meetings SOP handoff host and the results triage bar hardening (#11339):
// scope fencing and re-entry lock around notes.setSopStatus, strict review-day helpers, copy lock with
// invisible-only payloads, clamped progress and counts, and the polite empty-filter announcement.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteSopReviewDays } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { ActionItemTriageCounts } from '../src/lib/meeting-results-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Applied = (nextRevision: number, meta: { suggestedReviewDays: NoteSopReviewDays }) => Promise<void> | void;

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  applied: null as null | Applied,
  dialogMounts: 0,
  setSopCalls: [] as Array<{ slug: string; input: Record<string, unknown> }>,
  setSopImpl: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  invalidations: 0,
  toasts: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const original = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((...args: Parameters<typeof original>) => {
    state.invalidations += 1;
    return original(...args);
  }) as typeof qc.invalidateQueries;
  state.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: qc,
    clientForOrg: (slug: string) => ({
      notes: {
        setSopStatus: (input: Record<string, unknown>) => {
          state.setSopCalls.push({ slug, input });
          return state.setSopImpl ? state.setSopImpl(input) : Promise.resolve({ revision: Number(input.expectedRevision) + 1 });
        },
      },
    }),
    errorMessage: String,
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string) => {
    state.toasts.push(message);
  },
}));

vi.mock('../src/components/notes/note-sop-vy-dialog.tsx', () => ({
  NoteSopVyDialog: ({ onApplied }: { onApplied: Applied }) => {
    state.dialogMounts += 1;
    state.applied = onApplied;
    return <div data-testid="sop-dialog-stub" />;
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingSopVyDialogHost, isStrictIsoDay, nextMeetingSopReviewDate, normalizeReviewDueOn } = await import(
  '../src/components/meeting-sop-handoff.tsx'
);
const {
  MeetingResultsCopyMinutesButton,
  MeetingResultsTriageBar,
  MeetingResultsTriageEmpty,
  ResultsCopyButton,
  hasVisibleText,
  safeCount,
  safePercent,
} = await import('../src/components/meeting-results-triage-bar.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wrap = (node: ReactNode, locale: 'vi' | 'en' = 'en') =>
  renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

describe('SOP review-day helpers (#11339)', () => {
  it('accepts only real Gregorian days', () => {
    expect(isStrictIsoDay('2026-12-22')).toBe(true);
    expect(isStrictIsoDay('2028-02-29')).toBe(true);
    expect(isStrictIsoDay('2026-02-29')).toBe(false);
    expect(isStrictIsoDay('2026-13-01')).toBe(false);
    expect(isStrictIsoDay('2026-1-01')).toBe(false);
    expect(isStrictIsoDay(' 2026-12-22')).toBe(false);
    expect(isStrictIsoDay('')).toBe(false);
    expect(isStrictIsoDay(null)).toBe(false);
  });

  it('adds the cadence to a valid day and falls back on invalid input', () => {
    expect(nextMeetingSopReviewDate('2026-12-22', 90)).toBe('2027-03-22');
    expect(nextMeetingSopReviewDate('2026-01-31', 365)).toBe('2027-01-31');
    const fromBadDay = nextMeetingSopReviewDate('not-a-day', 90);
    expect(isStrictIsoDay(fromBadDay)).toBe(true);
    expect(fromBadDay).not.toBe('not-a-day');
    for (const bad of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 30]) {
      expect(nextMeetingSopReviewDate('2026-12-22', bad as NoteSopReviewDays)).toBe('2027-03-22');
    }
  });

  it('treats blank or malformed saved review days as unset', () => {
    expect(normalizeReviewDueOn(null)).toBeNull();
    expect(normalizeReviewDueOn(undefined)).toBeNull();
    expect(normalizeReviewDueOn('')).toBeNull();
    expect(normalizeReviewDueOn('   ')).toBeNull();
    expect(normalizeReviewDueOn('2026-02-30')).toBeNull();
    expect(normalizeReviewDueOn(' 2027-01-05 ')).toBe('2027-01-05');
  });
});

describe('MeetingSopVyDialogHost fencing (#11339)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.applied = null;
    state.dialogMounts = 0;
    state.setSopCalls.length = 0;
    state.setSopImpl = null;
    state.invalidations = 0;
    state.toasts.length = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  type HostProps = Parameters<typeof MeetingSopVyDialogHost>[0];
  const baseProps = (over: Partial<HostProps> = {}): HostProps => ({
    slug: 'acme',
    noteId: 'note-1',
    noteRevision: 3,
    open: true,
    onOpenChange: () => undefined,
    successToast: 'SOP saved',
    onSuccess: () => undefined,
    ...over,
  });

  function mount() {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      root,
      render: async (props: HostProps) => {
        await act(async () => {
          root.render(<MeetingSopVyDialogHost {...props} />);
        });
      },
    };
  }

  it('refuses to mount the dialog for a blank scope or an unusable revision', () => {
    for (const over of [
      { slug: '   ' },
      { slug: undefined },
      { noteId: '' },
      { noteId: ' \t' },
      { noteRevision: null },
      { noteRevision: -1 },
      { noteRevision: 1.5 },
      { noteRevision: Number.NaN },
      { open: false },
    ] satisfies Partial<HostProps>[]) {
      expect(wrap(<MeetingSopVyDialogHost {...baseProps(over)} />)).toBe('');
    }
    expect(wrap(<MeetingSopVyDialogHost {...baseProps()} />)).toContain('sop-dialog-stub');
  });

  it('computes and persists the review day when the saved one is blank', async () => {
    const onSuccess = vi.fn();
    const { render } = mount();
    await render(baseProps({ currentReviewDueOn: '  ', onSuccess }));
    await act(async () => {
      await state.applied?.(4, { suggestedReviewDays: 180 });
    });
    expect(state.setSopCalls).toHaveLength(1);
    const sent = state.setSopCalls[0]?.input.reviewDueOn;
    expect(isStrictIsoDay(sent)).toBe(true);
    expect(onSuccess).toHaveBeenCalledWith({ revision: 5, sopStatus: 'draft', reviewDueOn: sent });
    expect(state.toasts).toEqual(['SOP saved']);
    expect(state.invalidations).toBe(1);
  });

  it('keeps a valid saved review day without calling setSopStatus', async () => {
    const onSuccess = vi.fn();
    const { render } = mount();
    await render(baseProps({ currentReviewDueOn: '2027-06-01', currentSopStatus: 'active', onSuccess }));
    await act(async () => {
      await state.applied?.(4, { suggestedReviewDays: 90 });
    });
    expect(state.setSopCalls).toHaveLength(0);
    expect(onSuccess).toHaveBeenCalledWith({ revision: 4, sopStatus: 'active', reviewDueOn: '2027-06-01' });
  });

  it('ignores a returned revision that is not a usable integer at or above the applied one', async () => {
    const onSuccess = vi.fn();
    const { render } = mount();
    await render(baseProps({ onSuccess }));
    for (const revision of [2, Number.NaN, 'x', undefined]) {
      state.setSopImpl = () => Promise.resolve({ revision });
      await act(async () => {
        await state.applied?.(4, { suggestedReviewDays: 90 });
      });
    }
    expect(onSuccess).toHaveBeenCalledTimes(4);
    for (const call of onSuccess.mock.calls) {
      expect((call[0] as { revision: number }).revision).toBe(4);
    }
  });

  it('drops a second apply for the same scope while the first is in flight', async () => {
    const gate = deferred<unknown>();
    state.setSopImpl = () => gate.promise;
    const onSuccess = vi.fn();
    const { render } = mount();
    await render(baseProps({ onSuccess }));
    let first!: Promise<void> | void;
    await act(async () => {
      first = state.applied?.(4, { suggestedReviewDays: 90 });
      await state.applied?.(4, { suggestedReviewDays: 90 });
    });
    expect(state.setSopCalls).toHaveLength(1);
    await act(async () => {
      gate.resolve({ revision: 5 });
      await first;
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(state.toasts).toHaveLength(1);
  });

  it('stays silent when the org or note switches while setSopStatus is in flight', async () => {
    for (const over of [{ slug: 'other-org' }, { noteId: 'note-2' }] satisfies Partial<HostProps>[]) {
      const gate = deferred<unknown>();
      state.setSopImpl = () => gate.promise;
      state.toasts.length = 0;
      state.invalidations = 0;
      const onSuccess = vi.fn();
      const { root, render } = mount();
      await render(baseProps({ onSuccess }));
      const stale = state.applied;
      let pending!: Promise<void> | void;
      await act(async () => {
        pending = stale?.(4, { suggestedReviewDays: 90 });
        await flushMicrotasks();
      });
      await render(baseProps({ onSuccess, ...over }));
      await act(async () => {
        gate.resolve({ revision: 5 });
        await pending;
      });
      expect(onSuccess).not.toHaveBeenCalled();
      expect(state.toasts).toEqual([]);
      // The saved note is refreshed in the cache, but no UI feedback fires.
      expect(state.invalidations).toBe(1);
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
      await domHarness.teardownScopedDom();
    }
  });

  it('stays silent when the host unmounts while setSopStatus is in flight', async () => {
    const gate = deferred<unknown>();
    state.setSopImpl = () => gate.promise;
    const onSuccess = vi.fn();
    const { root, render } = mount();
    await render(baseProps({ onSuccess }));
    let pending!: Promise<void> | void;
    await act(async () => {
      pending = state.applied?.(4, { suggestedReviewDays: 90 });
      await flushMicrotasks();
    });
    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);
    gate.reject(new Error('network'));
    await pending;
    expect(onSuccess).not.toHaveBeenCalled();
    expect(state.toasts).toEqual([]);
    expect(state.invalidations).toBe(1);
  });

  it('keeps an apply stale after switching to another note and back', async () => {
    const gate = deferred<unknown>();
    state.setSopImpl = () => gate.promise;
    const onSuccess = vi.fn();
    const { render } = mount();
    await render(baseProps({ onSuccess }));
    let pending!: Promise<void> | void;
    await act(async () => {
      pending = state.applied?.(4, { suggestedReviewDays: 90 });
      await flushMicrotasks();
    });
    await render(baseProps({ onSuccess, noteId: 'note-2' }));
    await render(baseProps({ onSuccess }));
    await act(async () => {
      gate.resolve({ revision: 5 });
      await pending;
    });
    expect(onSuccess).not.toHaveBeenCalled();
    expect(state.toasts).toEqual([]);
  });
});

describe('Results triage bar hardening (#11339)', () => {
  const domHarness = createScopedDomHarness();
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  it('detects visible text and sanitizes counts and percentages', () => {
    expect(hasVisibleText('- [ ] Gửi báo giá')).toBe(true);
    expect(hasVisibleText('')).toBe(false);
    expect(hasVisibleText(' \n\t ')).toBe(false);
    expect(hasVisibleText('\u200B\u200C\u200D\u2060\uFEFF\u00AD\u202E')).toBe(false);
    expect(hasVisibleText(undefined)).toBe(false);
    expect(safeCount(3)).toBe(3);
    expect(safeCount(2.7)).toBe(2);
    expect(safeCount(-1)).toBe(0);
    expect(safeCount(Number.NaN)).toBe(0);
    expect(safeCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safePercent(42.4)).toBe(42);
    expect(safePercent(250)).toBe(100);
    expect(safePercent(-10)).toBe(0);
    expect(safePercent(Number.NaN)).toBe(0);
  });

  it('clamps the progress bar and shows only non-negative counts', () => {
    const counts = {
      all: Number.NaN,
      pending: -2,
      mine: 1.9,
      overdue: Number.POSITIVE_INFINITY,
      assigned: 7,
      dismissed: 0,
      active: 4,
      assignedPercent: 175,
    } as ActionItemTriageCounts;
    const html = wrap(
      <MeetingResultsTriageBar
        meetingId="m1"
        counts={counts}
        activeBucket="all"
        onSelectBucket={() => undefined}
        checklistPlainText="- [ ] Task"
        checklistItemCount={Number.NaN}
      />,
    );
    expect(html).toContain('aria-valuenow="100"');
    expect(html).toContain('width:100%');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
    expect(html).not.toContain('data-testid="action-items-progress-overdue"');
    // NaN item count disables the checklist copy.
    expect(html).toMatch(/\sdisabled=""[^>]*data-testid="results-copy-checklist"|data-testid="results-copy-checklist"[^>]*\sdisabled=""/);

    const negative = wrap(
      <MeetingResultsTriageBar
        meetingId="m1"
        counts={{ ...counts, assignedPercent: -40 }}
        activeBucket="all"
        onSelectBucket={() => undefined}
        checklistPlainText="- [ ] Task"
        checklistItemCount={1}
      />,
    );
    expect(negative).toContain('aria-valuenow="0"');
    expect(negative).toContain('width:0%');
  });

  it('hides minutes copy and disables checklist copy for invisible-only text', () => {
    expect(wrap(<MeetingResultsCopyMinutesButton meetingId="m1" minutesPlainText={'\u200B \n'} />)).toBe('');
    expect(wrap(<MeetingResultsCopyMinutesButton meetingId="m1" minutesPlainText="Minutes" />)).toContain(
      'data-testid="results-copy-minutes"',
    );
    const html = wrap(
      <ResultsCopyButton
        text={'\uFEFF\u2060'}
        label="Copy"
        copiedLabel="Copied"
        copiedAnnouncement="Copied."
        failedAnnouncement="Failed."
        testId="invisible-copy"
      />,
    );
    expect(html).toMatch(/\sdisabled=""[^>]*data-testid="invisible-copy"|data-testid="invisible-copy"[^>]*\sdisabled=""/);
  });

  it('announces the empty filter result politely and keeps the 44 px phone target', () => {
    const html = wrap(<MeetingResultsTriageEmpty onReset={() => undefined} />);
    expect(html).toMatch(/role="status"/);
    expect(html).toMatch(/aria-live="polite"/);
    expect(html).toContain('max-md:min-h-11');
  });

  it('locks rapid clicks to one clipboard write and recovers after a rejection', async () => {
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const writeText = vi.fn(() => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
      writable: true,
    });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
          <ResultsCopyButton
            text="- [ ] Send quote"
            label={en.meetings.results.triage.copyChecklist}
            copiedLabel={en.meetings.results.triage.copiedChecklist}
            copiedAnnouncement="Copied 1 action item to clipboard."
            failedAnnouncement={en.meetings.results.triage.copyFailed}
            testId="lock-copy"
          />
        </IntlProvider>,
      );
    });
    const btn = container.querySelector('[data-testid="lock-copy"]');
    const status = container.querySelector('[data-testid="lock-copy-status"]');

    await act(async () => {
      clickNode(btn);
      clickNode(btn);
      clickNode(btn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);

    await act(async () => {
      gates[0]?.reject(new Error('denied'));
      await flushMicrotasks();
    });
    expect(status?.textContent).toBe(en.meetings.results.triage.copyFailed);

    // Retrying clears the failure at once, before the clipboard settles.
    await act(async () => {
      clickNode(btn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(status?.textContent).toBe('');

    await act(async () => {
      gates[1]?.resolve();
      await flushMicrotasks();
    });
    expect(status?.textContent).toBe('Copied 1 action item to clipboard.');
    expect(btn?.textContent).toBe(en.meetings.results.triage.copiedChecklist);
  });
});
