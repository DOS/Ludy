// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting card on the published minutes (Meetings #6186): the text the "copy the agenda" button puts on the clipboard, and that the button is off, like the add button, while the start time is not a valid
// time (#7565), so it never copies a made-up midnight. Extended with mounted DOM hardening tests (#10176) for submit locks, epoch/unmount guards, clock/date validation, clipboard rejection fallback, and DOM ID isolation.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextMeetingStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred = { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  statuses: {} as Record<string, NextMeetingStatus>,
  calls: [] as { route: string; input: Record<string, unknown> }[],
  queue: {} as Record<string, ({ value: unknown } | { error: unknown } | { deferred: { promise: Promise<unknown> } })[]>,
  copyTextOverride: null as null | ((text: string, env: unknown) => Promise<boolean>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const route = path.join('.');
            const meetingId = opts?.input?.meetingId ?? '';
            const hasMockStatus = route === 'meetings.next.status' && state.statuses[meetingId] !== undefined;
            return {
              queryKey: hasMockStatus ? [...path, meetingId] : path,
              queryFn: async () => {
                if (route === 'meetings.next.status' && state.statuses[meetingId] !== undefined) {
                  return structuredClone(state.statuses[meetingId]);
                }
                throw new Error('not fetched');
              },
            };
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.calls.push({ route, input });
            const next = state.queue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            if (route === 'meetings.next.confirm') {
              return {
                eventId: 'evt-1',
                day: String(input.day ?? '2026-12-09'),
                startMinute: Number(input.startMinute ?? 540),
                lengthMinutes: Number(input.lengthMinutes ?? 60),
                alreadyAdded: false,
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

vi.mock('../src/lib/minutes-link.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/minutes-link.ts')>();
  return {
    ...actual,
    copyText: (text: string, env: Parameters<typeof actual.copyText>[1]) => {
      if (state.copyTextOverride) return state.copyTextOverride(text, env);
      return actual.copyText(text, env);
    },
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': Boolean(checked),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingNextMeeting,
  NextMeetingCard,
  formatNextMeetingDay,
  nextMeetingAgendaText,
  openItemsAgendaText,
  toMinute,
} = await import('../src/components/meeting-next.tsx');

const wrap = (node: ReactNode) => (
  <QueryClientProvider client={state.client}>
    <IntlProvider locale="en" messages={catalog('en')}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const status = (over: Partial<NextMeetingStatus> = {}): NextMeetingStatus => ({
  meetingId: '11111111-1111-4111-8111-111111111111',
  candidates: [{ day: '2026-12-09', itemTitle: 'Họp lại với khách A', added: false }],
  suggestions: [],
  startMinute: 540,
  lengthMinutes: 60,
  title: 'Họp tiếp: Giao ban tuần',
  agenda: ['Chốt báo giá', 'Gửi hợp đồng cho khách'],
  ...over,
});
const tagOf = (html: string, testId: string): string => new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`, 'u').exec(html)?.[0] ?? '';
// The attribute itself: the class names of a button hold "disabled:" variants whatever its state.
const isDisabled = (tag: string): boolean => /\sdisabled(?:=""|\s|>)/u.test(tag);

function deferred(): Deferred {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function codeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function click(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function fieldValue(node: FakeDomNode | null | undefined): string {
  if (!node) return '';
  if (node.value !== '') return node.value;
  const def = (node as unknown as { defaultValue?: string }).defaultValue;
  return typeof def === 'string' ? def : '';
}

function setFieldValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected an input field');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected a select node');
  for (const opt of node.options) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function byLabel(root: FakeDomNode, labelText: string): FakeDomNode | null {
  const label = root.querySelectorAll('label').find((el) => el.textContent === labelText);
  const forId = label?.getAttribute('for');
  if (!forId) return null;
  return root.querySelector(`[id="${forId}"]`);
}

describe('the next meeting card', () => {
  const dom = createScopedDomHarness(() => {
    state.client.clear();
    state.statuses = {};
    state.calls.length = 0;
    state.queue = {};
    state.copyTextOverride = null;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
    vi.restoreAllMocks();
  });

  function mount() {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    const render = async (node: ReactNode) => {
      await act(async () => {
        root.render(wrap(node));
        await flush();
      });
    };
    const act$ = async (fn: () => void) => {
      await act(async () => {
        fn();
        await flush();
      });
    };
    const confirmCalls = () => state.calls.filter((c) => c.route === 'meetings.next.confirm');
    return { container, root, render, act: act$, confirmCalls };
  }

  it('writes the agenda as text: the title, the day and the time, then the still-open items one to a line', () => {
    expect(nextMeetingAgendaText({ title: 'Họp tiếp: Giao ban tuần', dayText: 'Wednesday, December 9, 2026', minute: 540, agendaTitle: 'Agenda: what is still open', agenda: ['Chốt báo giá', 'Gửi hợp đồng'] })).toBe(
      'Họp tiếp: Giao ban tuần\nWednesday, December 9, 2026 09:00\n\nAgenda: what is still open\n- Chốt báo giá\n- Gửi hợp đồng',
    );
    // No open item: the heading and the list are left out, not an empty heading.
    expect(nextMeetingAgendaText({ title: 'Họp tiếp', dayText: 'Thursday, December 10, 2026', minute: 14 * 60 + 35, agendaTitle: 'Agenda', agenda: [] })).toBe('Họp tiếp\nThursday, December 10, 2026 14:35\n');
  });

  it('offers both buttons while the start time is valid and sets explicit type="button"', () => {
    state.client.setQueryData(['meetings', 'next', 'status'], status());
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />));
    expect(tagOf(html, 'next-add')).not.toBe('');
    expect(tagOf(html, 'next-copy')).not.toBe('');
    expect(tagOf(html, 'next-add')).toContain('type="button"');
    expect(tagOf(html, 'next-copy')).toContain('type="button"');
    expect(isDisabled(tagOf(html, 'next-add'))).toBe(false);
    expect(isDisabled(tagOf(html, 'next-copy'))).toBe(false);
    expect(html).not.toContain(en.meetings.next.needTime);
  });

  it('turns the copy button off with the add button, and says why, while the start time is not a valid time', () => {
    // A start that cannot be read as a time ("NaN:NaN" in the field) is what a cleared field amounts to.
    state.client.setQueryData(['meetings', 'next', 'status'], status({ startMinute: Number.NaN }));
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />));
    expect(html).toContain(en.meetings.next.needTime);
    expect(isDisabled(tagOf(html, 'next-add'))).toBe(true);
    expect(isDisabled(tagOf(html, 'next-copy'))).toBe(true);
    expect(tagOf(html, 'next-copy')).toContain('aria-describedby');
  });

  it('shows no card when neither the minutes nor the calendar give a day', () => {
    state.client.setQueryData(['meetings', 'next', 'status'], status({ candidates: [], suggestions: [] }));
    expect(renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />))).toBe('');
  });

  it('offers the recorder\'s free days as suggestions when no item gave a day, each at the start of its own free slot, and says nothing is saved yet (#7679)', () => {
    state.client.setQueryData(
      ['meetings', 'next', 'status'],
      status({
        candidates: [],
        suggestions: [
          { day: '2026-12-08', startMinute: 12 * 60, added: false },
          { day: '2026-12-09', startMinute: 540, added: false },
        ],
      }),
    );
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />));
    expect(html).toContain(en.meetings.next.descSuggested);
    expect(html).toContain('(suggestion)');
    expect(html).toContain(en.meetings.next.suggestedNote);
    // The time starts at the first suggestion's own free slot, not at the time of the meeting.
    expect(/<input[^>]*type="time"[^>]*>/u.exec(html)?.[0]).toContain('value="12:00"');
    // No item gave the day, so the card does not say it comes from one.
    expect(html).not.toContain('next-item');
    expect(isDisabled(tagOf(html, 'next-add'))).toBe(false);
  });

  it('does not call a day an agreement of the minutes when it came from the calendar, and keeps the plain card for the days of the minutes', () => {
    state.client.setQueryData(['meetings', 'next', 'status'], status());
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />));
    expect(html).not.toContain('(suggestion)');
    expect(html).not.toContain(en.meetings.next.suggestedNote);
    expect(html).toContain('next-item');
  });

  it('formats open-items fallback text and renders graceful empty dialog fallback when no date or slot is proposed (#8981)', () => {
    expect(
      openItemsAgendaText({
        title: '  Weekly sync  ',
        agendaTitle: 'Agenda: what is still open',
        agenda: ['Send quote', ' ', 'Check invoice'],
      }),
    ).toBe('Weekly sync\n\nAgenda: what is still open\n- Send quote\n- Check invoice');
    expect(openItemsAgendaText({ title: 'Weekly sync', agendaTitle: 'Agenda', agenda: [] })).toBe('Weekly sync');
    expect(openItemsAgendaText({ title: '', agendaTitle: 'Agenda', agenda: ['Task A'] })).toBe('Agenda\n- Task A');
    expect(openItemsAgendaText({ title: '', agendaTitle: 'Agenda', agenda: [] })).toBe('');

    state.client.setQueryData(['meetings', 'next', 'status'], status({ candidates: [], suggestions: [], agenda: [] }));
    const html = renderToStaticMarkup(
      wrap(
        <MeetingNextMeeting
          meetingId="m1"
          inDialog
          fallbackTitle="Weekly sync"
          fallbackAgenda={['Send quote', 'Check invoice']}
        />,
      ),
    );
    expect(html).toContain('data-testid="meeting-next-empty"');
    expect(html).toContain(en.meetings.next.emptyTitle);
    expect(html).toContain('data-testid="next-copy-open-items"');
    expect(html).toContain('Send quote');
    expect(html).toContain('Check invoice');
  });

  it('validates HH:MM clock bounds strictly in toMinute and blocks out-of-range inputs (#10176)', async () => {
    expect(toMinute('00:00')).toBe(0);
    expect(toMinute('09:00')).toBe(540);
    expect(toMinute('14:33')).toBe(875);
    expect(toMinute('23:55')).toBe(1435);
    expect(toMinute('23:59')).toBe(1435);
    expect(toMinute('24:00')).toBeNull();
    expect(toMinute('25:00')).toBeNull();
    expect(toMinute('12:60')).toBeNull();
    expect(toMinute('12:75')).toBeNull();
    expect(toMinute('9:00')).toBeNull();
    expect(toMinute('')).toBeNull();
    expect(toMinute('NaN:NaN')).toBeNull();

    const m = mount();
    await m.render(<NextMeetingCard meetingId="m1" status={status()} refresh={() => undefined} />);
    const timeInput = byLabel(m.container, en.meetings.next.time);
    await m.act(() => setFieldValue(timeInput, '25:00'));
    expect(timeInput?.getAttribute('aria-invalid')).toBe('true');
    expect(m.container.textContent).toContain(en.meetings.next.needTime);
    expect(m.container.querySelector('[data-testid="next-add"]')?.disabled).toBe(true);
    expect(m.container.querySelector('[data-testid="next-copy"]')?.disabled).toBe(true);

    await m.act(() => setFieldValue(timeInput, '12:75'));
    expect(m.container.querySelector('[data-testid="next-add"]')?.disabled).toBe(true);
    await m.act(() => setFieldValue(timeInput, '10:15'));
    expect(timeInput?.getAttribute('aria-invalid')).toBe('false');
    expect(m.container.querySelector('[data-testid="next-add"]')?.disabled).toBe(false);
    await act(async () => m.root.unmount());
  });

  it('formats ISO calendar days safely in formatNextMeetingDay and never throws RangeError on malformed dates (#10176)', () => {
    expect(formatNextMeetingDay('2026-12-09', 'en')).toBe('Wednesday, December 9, 2026');
    expect(formatNextMeetingDay('2024-02-29', 'en')).toBe('Thursday, February 29, 2024');
    // Calendar rollover and malformed strings fall back to the raw string safely.
    expect(formatNextMeetingDay('2026-02-30', 'en')).toBe('2026-02-30');
    expect(formatNextMeetingDay('2026-02-29', 'en')).toBe('2026-02-29');
    expect(formatNextMeetingDay('2026-13-01', 'en')).toBe('2026-13-01');
    expect(formatNextMeetingDay('not-a-date', 'en')).toBe('not-a-date');
    expect(formatNextMeetingDay('', 'en')).toBe('');

    state.client.setQueryData(
      ['meetings', 'next', 'status'],
      status({
        candidates: [
          { day: '2026-02-30', itemTitle: 'Invalid calendar day', added: false },
          { day: 'not-a-date', itemTitle: 'Malformed day', added: false },
        ],
      }),
    );
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m-bad-date" />));
    expect(html).toContain('2026-02-30');
    expect(html).toContain('not-a-date');
  });

  it('prevents double-submit synchronously, disables controls while pending, and catches invalidateQueries rejections (#10176)', async () => {
    const pending = deferred();
    state.queue['meetings.next.confirm'] = [{ deferred: pending }];
    const refresh = vi.fn();
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries').mockRejectedValueOnce(new Error('calendar refetch down'));

    const m = mount();
    await m.render(<NextMeetingCard meetingId="m1" status={status()} refresh={refresh} />);
    const addBtn = m.container.querySelector('[data-testid="next-add"]');
    const copyBtn = m.container.querySelector('[data-testid="next-copy"]');
    expect(addBtn?.getAttribute('type')).toBe('button');
    expect(copyBtn?.getAttribute('type')).toBe('button');
    expect(addBtn?.className).toContain('max-md:min-h-11');
    expect(copyBtn?.className).toContain('max-md:min-h-11');

    // Two synchronous clicks before React re-renders only fire one mutation.
    await m.act(() => {
      click(addBtn);
      click(addBtn);
    });
    expect(m.confirmCalls()).toHaveLength(1);

    // Day, time, length, Confirm, and Copy are all disabled while add.isPending.
    expect(byLabel(m.container, en.meetings.next.day)?.disabled).toBe(true);
    expect(byLabel(m.container, en.meetings.next.time)?.disabled).toBe(true);
    expect(byLabel(m.container, en.meetings.next.length)?.disabled).toBe(true);
    expect(m.container.querySelector('[data-testid="next-add"]')?.disabled).toBe(true);
    expect(m.container.querySelector('[data-testid="next-copy"]')?.disabled).toBe(true);

    await act(async () => {
      pending.resolve({
        eventId: 'evt-1',
        day: '2026-12-09',
        startMinute: 540,
        lengthMinutes: 60,
        alreadyAdded: false,
      });
      await flush();
    });

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(m.container.querySelector('[data-testid="next-state"]')?.textContent).toContain(en.meetings.next.saved);
    expect(byLabel(m.container, en.meetings.next.day)?.disabled).toBe(false);
    expect(byLabel(m.container, en.meetings.next.time)?.disabled).toBe(false);
    expect(byLabel(m.container, en.meetings.next.length)?.disabled).toBe(false);
    expect(m.container.querySelector('[data-testid="next-add"]')?.disabled).toBe(false);
    expect(m.container.querySelector('[data-testid="next-copy"]')?.disabled).toBe(false);
    await act(async () => m.root.unmount());
  });

  it('discards stale confirm settlements after edit or unmount and refreshes on active-epoch date/slot errors (#10176)', async () => {
    const pending1 = deferred();
    const pending2 = deferred();
    const pending3 = deferred();
    state.queue['meetings.next.confirm'] = [{ deferred: pending1 }, { deferred: pending2 }, { deferred: pending3 }];
    const refresh = vi.fn();

    const m = mount();
    await m.render(<NextMeetingCard meetingId="m1" status={status()} refresh={refresh} />);
    await m.act(() => click(m.container.querySelector('[data-testid="next-add"]')));
    expect(m.confirmCalls()).toHaveLength(1);

    // Editing bumps epoch and invalidates the in-flight mutation before it resolves.
    await m.act(() => setFieldValue(byLabel(m.container, en.meetings.next.time), '10:30'));
    await act(async () => {
      pending1.resolve({
        eventId: 'evt-stale',
        day: '2026-12-09',
        startMinute: 540,
        lengthMinutes: 60,
        alreadyAdded: false,
      });
      await flush();
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(m.container.querySelector('[data-testid="next-state"]')?.textContent).not.toContain(en.meetings.next.saved);

    // Editing again before a second in-flight mutation rejects discards the stale error and refresh.
    await m.act(() => click(m.container.querySelector('[data-testid="next-add"]')));
    expect(m.confirmCalls()).toHaveLength(2);
    expect(m.confirmCalls()[1]?.input.startMinute).toBe(630);
    await m.act(() => setFieldValue(byLabel(m.container, en.meetings.next.time), '11:00'));
    await act(async () => {
      pending2.reject(codeError('NEXT_MEETING_DATE_INVALID', 'stale date error'));
      await flush();
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(m.container.textContent).not.toContain('stale date error');

    // A new submission with the latest edited time settles normally and refreshes on active-epoch slot busy error.
    await m.act(() => click(m.container.querySelector('[data-testid="next-add"]')));
    expect(m.confirmCalls()).toHaveLength(3);
    expect(m.confirmCalls()[2]?.input.startMinute).toBe(660);
    await act(async () => {
      pending3.reject(codeError('NEXT_MEETING_SLOT_BUSY', 'slot is busy'));
      await flush();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(m.container.textContent).toContain('slot is busy');

    // Unmounting while a confirm is in flight discards settlement cleanly.
    const pendingUnmount = deferred();
    state.queue['meetings.next.confirm'] = [{ deferred: pendingUnmount }];
    await m.act(() => click(m.container.querySelector('[data-testid="next-add"]')));
    expect(m.confirmCalls()).toHaveLength(4);
    await act(async () => m.root.unmount());
    await act(async () => {
      pendingUnmount.resolve({
        eventId: 'evt-after-unmount',
        day: '2026-12-09',
        startMinute: 660,
        lengthMinutes: 60,
        alreadyAdded: false,
      });
      await flush();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('catches clipboard rejections in both copy and copyOpenItems and opens manual-copy textarea safely (#10176)', async () => {
    state.copyTextOverride = async () => {
      throw new Error('clipboard permission denied');
    };

    const m = mount();
    await m.render(<NextMeetingCard meetingId="m1" status={status()} refresh={() => undefined} />);
    await m.act(() => click(m.container.querySelector('[data-testid="next-copy"]')));

    const cardFallback = m.container.querySelector('[data-testid="next-copy-fallback"]') as
      | (FakeDomNode & { defaultValue?: string })
      | null;
    expect(cardFallback).not.toBeNull();
    expect(cardFallback?.value || cardFallback?.defaultValue).toContain('- Chốt báo giá');
    expect(m.container.querySelector('[data-testid="next-state"]')?.textContent).toContain(en.meetings.next.copyFailed);

    // Dialog empty fallback: copyOpenItems catches rejections and renders manual-copy textarea.
    state.statuses['m-empty'] = status({ meetingId: 'm-empty', candidates: [], suggestions: [], agenda: [] });
    await m.render(
      <MeetingNextMeeting
        meetingId="m-empty"
        inDialog
        fallbackTitle="Weekly sync"
        fallbackAgenda={['Send quote', 'Confirm schedule']}
      />,
    );
    await m.act(() => click(m.container.querySelector('[data-testid="next-copy-open-items"]')));

    const openFallback = m.container.querySelector('[data-testid="next-fallback-copy-text"]') as
      | (FakeDomNode & { defaultValue?: string })
      | null;
    expect(openFallback).not.toBeNull();
    expect(openFallback?.value || openFallback?.defaultValue).toContain('- Send quote');
    expect(m.container.querySelector('[data-testid="next-fallback-state"]')?.textContent).toContain(en.meetings.next.copyFailed);

    // Unmounting before a deferred clipboard rejection settles causes no state updates or unhandled errors.
    const pendingCopy = deferred();
    state.copyTextOverride = () => pendingCopy.promise as Promise<boolean>;
    await m.act(() => click(m.container.querySelector('[data-testid="next-copy-open-items"]')));
    await act(async () => m.root.unmount());
    await act(async () => {
      pendingCopy.reject(new Error('rejected after unmount'));
      await flush();
    });
  });

  it('resets all form, error, copy, and in-flight state on meetingId change and isolates DOM IDs via useId() (#10176)', async () => {
    const statusA = status({
      meetingId: 'm-a',
      candidates: [
        { day: '2026-12-09', itemTitle: 'Item A1', added: false },
        { day: '2026-12-10', itemTitle: 'Item A2', added: false },
      ],
      startMinute: 540,
      lengthMinutes: 60,
    });
    const statusB = status({
      meetingId: 'm-b',
      candidates: [{ day: '2026-12-15', itemTitle: 'Item B1', added: false }],
      startMinute: 600,
      lengthMinutes: 45,
    });

    const statusC = status({
      meetingId: 'm-c',
      candidates: [{ day: '2026-12-18', itemTitle: 'Item C1', added: false }],
      startMinute: 660,
      lengthMinutes: 30,
    });

    const refresh = vi.fn();
    state.copyTextOverride = async () => {
      throw new Error('denied');
    };
    state.queue['meetings.next.confirm'] = [{ error: new Error('confirm failed on A') }];

    const m = mount();
    await m.render(<NextMeetingCard meetingId="m-a" status={statusA} refresh={refresh} />);
    await m.act(() => setSelectValue(byLabel(m.container, en.meetings.next.day), '2026-12-10'));
    await m.act(() => setFieldValue(byLabel(m.container, en.meetings.next.time), '15:30'));
    await m.act(() => setSelectValue(byLabel(m.container, en.meetings.next.length), '90'));
    await m.act(() => click(m.container.querySelector('[data-testid="next-copy"]')));
    expect(m.container.querySelector('[data-testid="next-copy-fallback"]')).not.toBeNull();
    await m.act(() => click(m.container.querySelector('[data-testid="next-add"]')));
    expect(m.container.textContent).toContain('confirm failed on A');

    // Switching meetingId resets day, time, length, error, and manualCopy completely.
    await m.render(<NextMeetingCard meetingId="m-b" status={statusB} refresh={refresh} />);
    expect(byLabel(m.container, en.meetings.next.day)?.value).toBe('2026-12-15');
    expect(fieldValue(byLabel(m.container, en.meetings.next.time))).toBe('10:00');
    expect(byLabel(m.container, en.meetings.next.length)?.value).toBe('45');
    expect(m.container.querySelector('[data-testid="next-copy-fallback"]')).toBeNull();
    expect(m.container.textContent).not.toContain('confirm failed on A');
    expect(m.container.querySelector('[data-testid="next-add"]')?.disabled).toBe(false);

    // An in-flight confirm from meeting B resolving after switching to meeting C is discarded and does not unlock meeting C.
    const pendingB = deferred();
    const pendingC = deferred();
    state.queue['meetings.next.confirm'] = [{ deferred: pendingB }, { deferred: pendingC }];
    await m.act(() => click(m.container.querySelector('[data-testid="next-add"]')));
    expect(m.confirmCalls()).toHaveLength(2);

    await m.render(<NextMeetingCard meetingId="m-c" status={statusC} refresh={refresh} />);
    expect(byLabel(m.container, en.meetings.next.day)?.value).toBe('2026-12-18');
    expect(fieldValue(byLabel(m.container, en.meetings.next.time))).toBe('11:00');
    expect(byLabel(m.container, en.meetings.next.length)?.value).toBe('30');
    await m.act(() => click(m.container.querySelector('[data-testid="next-add"]')));
    expect(m.confirmCalls()).toHaveLength(3);
    expect(m.confirmCalls()[2]?.input).toMatchObject({
      meetingId: 'm-c',
      day: '2026-12-18',
      startMinute: 660,
      lengthMinutes: 30,
    });

    await act(async () => {
      pendingB.resolve({
        eventId: 'evt-b',
        day: '2026-12-15',
        startMinute: 600,
        lengthMinutes: 45,
        alreadyAdded: false,
      });
      await flush();
    });
    // Still pending for C; B's stale completion did not mark saved, call refresh, or unlock C.
    expect(refresh).not.toHaveBeenCalled();
    expect(m.container.querySelector('[data-testid="next-state"]')?.textContent).not.toContain(en.meetings.next.saved);
    expect(m.container.querySelector('[data-testid="next-add"]')?.disabled).toBe(true);

    await act(async () => {
      pendingC.resolve({
        eventId: 'evt-c',
        day: '2026-12-18',
        startMinute: 660,
        lengthMinutes: 30,
        alreadyAdded: false,
      });
      await flush();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(m.container.querySelector('[data-testid="next-state"]')?.textContent).toContain(en.meetings.next.saved);

    // Simultaneous inline + dialog mounts for the same meetingId produce strictly unique DOM IDs.
    state.statuses['m-shared'] = status({ meetingId: 'm-shared', startMinute: Number.NaN });
    await m.render(
      <div>
        <MeetingNextMeeting meetingId="m-shared" />
        <MeetingNextMeeting meetingId="m-shared" inDialog />
      </div>,
    );
    const cards = m.container.querySelectorAll('[data-testid="meeting-next"]');
    expect(cards).toHaveLength(2);
    const allIds = m.container
      .querySelectorAll('[id]')
      .map((el) => el.getAttribute('id'))
      .filter((id): id is string => Boolean(id));
    expect(allIds.length).toBeGreaterThanOrEqual(8);
    expect(new Set(allIds).size).toBe(allIds.length);
    for (const card of cards) {
      for (const labelText of [en.meetings.next.day, en.meetings.next.time, en.meetings.next.length]) {
        expect(byLabel(card, labelText)).not.toBeNull();
      }
      const describedBy = card.querySelector('[data-testid="next-add"]')?.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      expect(card.querySelector(`[id="${describedBy}"]`)?.textContent).toContain(en.meetings.next.needTime);
    }
    await act(async () => m.root.unmount());
  });
});
