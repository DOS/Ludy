// SPDX-License-Identifier: AGPL-3.0-only
// Org fencing, real calendar dates, schedule read errors, duration bounds and locks of MeetingActionTimebox (#11424).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  NoteMeetingHandoffActionItemTodo,
  TodoFromMeetingActionItemsResult,
  TodoTimeblocked,
  TodoUntimeblocked,
} from '@ludy/kernel-contract';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import type { SlotConflictSummary } from '../src/lib/meeting-timebox-suggest.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

interface DateFieldProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean | undefined;
}

const mockState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  toastCalls: [] as string[],
  calendar: vi.fn(),
  agenda: vi.fn(),
  todos: vi.fn(),
  fromMeetingActionItem: vi.fn(),
  timeblock: vi.fn(),
  untimeblock: vi.fn(),
  dateField: null as unknown as DateFieldProps,
  conflicts: null as SlotConflictSummary | null,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string) => mockState.toastCalls.push(message),
}));

vi.mock('../src/lib/meeting-timebox-suggest.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-timebox-suggest.ts')>();
  return {
    ...actual,
    describeSlotConflicts: (input: Parameters<typeof actual.describeSlotConflicts>[0]) =>
      mockState.conflicts ?? actual.describeSlotConflicts(input),
  };
});

// The field's own parsing has its tests; here it hands over whatever a picker could, impossible dates included.
vi.mock('../src/components/date-input.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/date-input.tsx')>()),
  datesBlockSave: () => false,
  DateInput: (props: DateFieldProps) => {
    mockState.dateField = props;
    return <span data-testid="date-field">{props.value}</span>;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({
    defaultOptions: { queries: { retryDelay: 1, retryOnMount: false }, mutations: { retry: false } },
  });
  return {
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    queryClient: mockState.client,
    orpc: {
      calendar: {
        get: {
          queryOptions: (opts?: { input?: unknown }) => ({
            queryKey: ['calendar', 'get', opts?.input ?? null],
            queryFn: () => mockState.calendar(opts?.input),
          }),
          key: () => ['calendar', 'get'],
        },
      },
      meetings: {
        agenda: {
          list: { queryOptions: () => ({ queryKey: ['meetings', 'agenda'], queryFn: () => mockState.agenda() }) },
        },
      },
      notes: {
        key: () => ['notes'],
        meetingHandoffState: { key: () => ['notes', 'meetingHandoffState'] },
        todos: {
          list: { queryOptions: () => ({ queryKey: ['notes', 'todos', 'list'], queryFn: () => mockState.todos() }) },
          fromMeetingActionItem: { call: (...args: unknown[]) => mockState.fromMeetingActionItem(...args) },
          timeblock: { call: (...args: unknown[]) => mockState.timeblock(...args) },
          untimeblock: { call: (...args: unknown[]) => mockState.untimeblock(...args) },
        },
      },
    },
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open: isOpen, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        const renderEl = render as ReactElement<Record<string, unknown>>;
        return children === undefined
          ? cloneElement(renderEl, { ...rest, onClick })
          : cloneElement(renderEl, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({
      children,
      align: _align,
      side: _side,
      sideOffset: _sideOffset,
      container: _container,
      ...rest
    }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingActionTimebox,
  buildRangeBounds,
  formatScheduledTimeboxLabel,
  normalizeDurationMinutes,
  sanitizeInlineText,
} = await import('../src/components/meeting-action-timebox.tsx');

const MEETING = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
const TODO = '33333333-3333-4333-8333-333333333333';
const CAL = '44444444-4444-4444-8444-444444444444';
const IMPOSSIBLE_DATES = ['2026-02-31', '2026-13-45', '0000-00-00'];
const text = en.meetings.results.timebox;

const CREATED: TodoFromMeetingActionItemsResult = {
  todos: [{ actionItemId: ITEM, todoId: TODO, revision: 1, created: true }],
};
const SCHEDULED: TodoTimeblocked = { todoId: TODO, revision: 3, durationMinutes: 60, calendarEventId: CAL };

function savedTodo(overrides: Partial<NoteMeetingHandoffActionItemTodo> = {}): NoteMeetingHandoffActionItemTodo {
  return {
    actionItemId: ITEM,
    todoId: TODO,
    revision: 2,
    status: 'open',
    dueOn: '2026-12-23',
    dueTime: '09:30',
    durationMinutes: 60,
    timeZone: 'Asia/Ho_Chi_Minh',
    calendarEventId: CAL,
    ...overrides,
  };
}

describe('timebox helpers (#11424)', () => {
  it('builds a valid range from impossible dates instead of throwing', () => {
    for (const day of [...IMPOSSIBLE_DATES, 'not-a-day', '']) {
      const { from, to } = buildRangeBounds([day], 'Asia/Ho_Chi_Minh');
      expect(Date.parse(to)).toBeGreaterThan(Date.parse(from));
    }
    expect(buildRangeBounds(['2026-02-31', '2026-03-02'], 'Asia/Ho_Chi_Minh')).toEqual({
      from: '2026-03-01T17:00:00.000Z',
      to: '2026-03-02T17:00:00.000Z',
    });
  });

  it('normalizes a duration to whole minutes the kernel accepts', () => {
    for (const bad of [Number.NaN, -15, 0, Number.POSITIVE_INFINITY, null, undefined]) {
      expect(normalizeDurationMinutes(bad)).toBe(30);
    }
    expect(normalizeDurationMinutes(30.7)).toBe(31);
    expect(normalizeDurationMinutes(5)).toBe(15);
    expect(normalizeDurationMinutes(900)).toBe(480);
    expect(normalizeDurationMinutes(60)).toBe(60);
  });

  it('labels only a real date and time', () => {
    for (const day of IMPOSSIBLE_DATES) expect(formatScheduledTimeboxLabel(day, '09:30', 30, 'en')).toBe('');
    expect(formatScheduledTimeboxLabel('2026-12-23', '25:00', 30, 'en')).toBe('');
    expect(formatScheduledTimeboxLabel('2026-12-23', '09:30', Number.NaN, 'en')).toBe('23/12 09:30 (30m)');
  });

  it('strips bidi, control and invisible characters', () => {
    expect(sanitizeInlineText('\u202eTe\u0302\u0301t\u200b\u0007\n2027\u2069')).toBe('T\u1ebft 2027');
    expect(sanitizeInlineText(null)).toBe('');
  });
});

describe('MeetingActionTimebox hardening (#11424)', () => {
  const domHarness = createScopedDomHarness(() => {
    mockState.client.clear();
  });

  beforeEach(() => {
    // A Tuesday morning, so the next seven days always hold a free working slot.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-22T01:00:00.000Z') });
    mockState.toastCalls.length = 0;
    mockState.conflicts = null;
    mockState.calendar.mockReset().mockResolvedValue({ events: [] });
    mockState.agenda.mockReset().mockResolvedValue({ events: [] });
    mockState.todos.mockReset().mockResolvedValue([]);
    mockState.fromMeetingActionItem.mockReset();
    mockState.timeblock.mockReset();
    mockState.untimeblock.mockReset();
  });

  afterEach(async () => {
    setCurrentOrg(null);
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
  });

  function mount() {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
    return {
      container,
      find,
      render: async (todo: NoteMeetingHandoffActionItemTodo | null, slug = 'org-a') => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={mockState.client}>
              <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
                <MeetingActionTimebox meetingId={MEETING} actionItemId={ITEM} savedTodo={todo} slug={slug} />
              </IntlProvider>
            </QueryClientProvider>,
          );
          await flushMicrotasks();
        });
      },
      click: async (testId: string) => {
        await act(async () => {
          clickNode(find(testId));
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
      pickDate: async (day: string) => {
        await act(async () => {
          mockState.dateField.onChange(day);
          await flushMicrotasks();
        });
      },
    };
  }

  async function settle(run: () => void): Promise<void> {
    await act(async () => {
      run();
      await flushMicrotasks();
    });
  }

  async function waitUntil(check: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      if (check()) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await flushMicrotasks();
      });
    }
    throw new Error(`Timed out waiting for ${what}`);
  }

  it('closes on an org switch and keeps late answers of the old org away from the caches of the new one', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const schedule = makeDeferred<TodoTimeblocked>();
      const clear = makeDeferred<TodoUntimeblocked>();
      mockState.timeblock.mockReturnValueOnce(schedule.promise);
      mockState.untimeblock.mockReturnValueOnce(clear.promise);
      const view = mount();
      const invalidate = vi.spyOn(mockState.client, 'invalidateQueries');

      await view.render(savedTodo());
      await view.click('timebox-action-item-badge');
      await view.click('timebox-action-item-confirm');
      expect(mockState.timeblock).toHaveBeenCalledTimes(1);

      await view.render(savedTodo(), 'org-b');
      expect(view.find('timebox-action-item-popover')).toBeNull();
      await view.click('timebox-action-item-badge');
      expect(view.find('timebox-action-item-confirm')?.disabled).toBe(false);
      await view.click('timebox-action-item-clear');
      expect(mockState.untimeblock).toHaveBeenCalledTimes(1);

      await view.render(savedTodo(), 'org-c');
      invalidate.mockClear();
      await settle(() => {
        if (outcome === 'resolve') {
          schedule.resolve(SCHEDULED);
          clear.resolve({ todoId: TODO, revision: 4, clearedDueTime: true });
        } else {
          schedule.reject(new Error('late failure'));
          clear.reject(new Error('late failure'));
        }
      });
      expect(invalidate).not.toHaveBeenCalled();
      expect(mockState.toastCalls).toHaveLength(0);
      await view.click('timebox-action-item-badge');
      expect(view.container.textContent).not.toContain('late failure');

      await domHarness.teardownScopedDom();
      mockState.timeblock.mockClear();
      mockState.untimeblock.mockClear();
      invalidate.mockRestore();
    }
  });

  it('does not send the second step to another org', async () => {
    const created = makeDeferred<TodoFromMeetingActionItemsResult>();
    mockState.fromMeetingActionItem.mockReturnValueOnce(created.promise);
    const view = mount();
    await view.render(null);
    await view.click('timebox-action-item-trigger');
    await view.click('timebox-action-item-confirm');
    expect(mockState.fromMeetingActionItem).toHaveBeenCalledTimes(1);

    await view.render(null, 'org-b');
    await settle(() => created.resolve(CREATED));
    expect(mockState.timeblock).not.toHaveBeenCalled();
  });

  it('stops at the first step when the org switch left the page', async () => {
    const created = makeDeferred<TodoFromMeetingActionItemsResult>();
    mockState.fromMeetingActionItem.mockReturnValueOnce(created.promise);
    setCurrentOrg('org-a');
    const view = mount();
    await view.render(null);
    await view.click('timebox-action-item-trigger');
    await view.click('timebox-action-item-confirm');
    expect(mockState.fromMeetingActionItem).toHaveBeenCalledTimes(1);

    await view.unmount();
    setCurrentOrg('org-b');
    const invalidate = vi.spyOn(mockState.client, 'invalidateQueries');
    await settle(() => created.resolve(CREATED));
    expect(mockState.timeblock).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('disables Confirm for an impossible date and survives one saved on the to-do', async () => {
    const view = mount();
    await view.render(savedTodo({ dueOn: '2026-02-31', durationMinutes: Number.NaN }));
    expect(view.find('timebox-action-item-badge')).toBeNull();
    await view.click('timebox-action-item-trigger');
    expect(mockState.dateField.value).toBe('2026-12-22');
    expect(view.find('timebox-duration-30')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.find('timebox-action-item-confirm')?.disabled).toBe(false);

    for (const day of IMPOSSIBLE_DATES) {
      await view.pickDate(day);
      expect(view.find('timebox-action-item-confirm')?.disabled).toBe(true);
    }
    await view.pickDate('2026-12-24');
    expect(view.find('timebox-action-item-confirm')?.disabled).toBe(false);
  });

  it('says that a schedule source failed and retries that source only', async () => {
    mockState.agenda.mockRejectedValue(new Error('agenda down'));
    const view = mount();
    await view.render(savedTodo());
    await view.click('timebox-action-item-badge');
    await waitUntil(() => view.find('timebox-schedule-retry') !== null, 'the schedule error');

    expect(view.find('timebox-schedule-error')?.querySelector('[role="alert"]')?.textContent).toContain('agenda down');
    expect(view.find('timebox-schedule-retry')?.className).toContain('max-md:min-h-11');
    const calls = [mockState.calendar.mock.calls.length, mockState.todos.mock.calls.length];

    mockState.agenda.mockResolvedValue({ events: [] });
    await view.click('timebox-schedule-retry');
    await waitUntil(() => view.find('timebox-schedule-error') === null, 'the error to clear');
    expect([mockState.calendar.mock.calls.length, mockState.todos.mock.calls.length]).toEqual(calls);
    expect(view.find('timebox-suggested-slot')).not.toBeNull();
  });

  it('reports the calendar and the to-do list too, and stays quiet for a module that is off', async () => {
    const off = Object.assign(new Error('module off'), { code: 'MODULE_OFF' });
    mockState.calendar.mockRejectedValue(new Error('calendar down'));
    mockState.todos.mockRejectedValue(new Error('to-dos down'));
    mockState.agenda.mockRejectedValue(off);
    const view = mount();
    await view.render(savedTodo());
    await view.click('timebox-action-item-badge');
    const message = () => view.find('timebox-schedule-error')?.textContent ?? '';
    await waitUntil(() => message().includes('calendar down') && message().includes('to-dos down'), 'both errors');
    expect(message()).not.toContain('module off');
  });

  it('shows loading, then the error, of a day outside the primary window', async () => {
    const extra = makeDeferred<{ events: [] }>();
    const view = mount();
    await view.render(savedTodo());
    await view.click('timebox-action-item-badge');
    await waitUntil(() => view.find('timebox-suggested-slot') !== null, 'the first slots');
    expect(view.container.textContent).not.toContain(text.loadingSlots);

    mockState.calendar.mockReturnValueOnce(extra.promise).mockRejectedValue(new Error('extra day down'));
    await view.pickDate('2027-06-08');
    expect(view.container.textContent).toContain(text.loadingSlots);

    await settle(() => extra.reject(new Error('extra day down')));
    await waitUntil(() => view.find('timebox-schedule-error') !== null, 'the extra day error');
    expect(view.container.textContent).not.toContain(text.loadingSlots);
    // Back inside the window the extra day no longer matters.
    await view.pickDate('2026-12-24');
    expect(view.find('timebox-schedule-error')).toBeNull();
  });

  it('locks slots, durations and fields while saving', async () => {
    const schedule = makeDeferred<TodoTimeblocked>();
    mockState.timeblock.mockReturnValueOnce(schedule.promise);
    const view = mount();
    await view.render(savedTodo());
    await view.click('timebox-action-item-badge');
    await waitUntil(() => view.find('timebox-suggested-slot') !== null, 'the first slots');
    const timeField = () => view.container.querySelector(`input[aria-label="${text.startTimeLabel}"]`);
    expect(view.find('timebox-suggested-slot')?.disabled).toBe(false);
    expect(timeField()?.disabled).toBe(false);

    await view.click('timebox-action-item-confirm');
    expect(view.find('timebox-suggested-slot')?.disabled).toBe(true);
    expect(view.find('timebox-duration-30')?.disabled).toBe(true);
    expect(mockState.dateField.disabled).toBe(true);
    expect(timeField()?.disabled).toBe(true);

    await settle(() => schedule.reject(new Error('busy')));
    expect(view.find('timebox-suggested-slot')?.disabled).toBe(false);
    expect(mockState.dateField.disabled).toBe(false);
  });

  it('announces conflicts politely with a clean holiday name', async () => {
    mockState.conflicts = {
      holiday: { name: '\u202eQu\u1ed1c kh\u00e1nh\u200b' } as NonNullable<SlotConflictSummary['holiday']>,
      reasons: [],
      overlapsTodoCount: 0,
    };
    const view = mount();
    await view.render(savedTodo());
    await view.click('timebox-action-item-badge');
    const warning = view.find('timebox-conflict-warning');
    expect(warning?.parentNode?.getAttribute('role')).toBe('status');
    expect(warning?.parentNode?.getAttribute('aria-live')).toBe('polite');
    expect(warning?.textContent).toContain('(Qu\u1ed1c kh\u00e1nh)');
  });
});
