// SPDX-License-Identifier: AGPL-3.0-only
// SSR, deep-link, and mounted DOM hardening tests for MeetingActionTimebox (#8659, #10038).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  NoteMeetingHandoffActionItemTodo,
  TodoFromMeetingActionItemsResult,
  TodoTimeblocked,
  TodoUntimeblocked,
} from '@ludy/kernel-contract';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { buildMyWorkCalendarHref, parseMyWorkCalendarSearch } from '../src/lib/my-work-prefs.ts';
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

const mockState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  toastCalls: [] as Array<{ message: string; tone?: string }>,
  fromMeetingActionItem: vi.fn(),
  timeblock: vi.fn(),
  untimeblock: vi.fn(),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    mockState.toastCalls.push(tone !== undefined ? { message, tone } : { message });
    return mockState.toastCalls.length;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  return {
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    queryClient: mockState.client,
    orpc: {
      calendar: {
        get: {
          queryOptions: (opts?: { input?: unknown }) => ({
            queryKey: ['calendar', 'get', opts?.input ?? null],
            queryFn: async () => ({ events: [] }),
          }),
          key: () => ['calendar', 'get'],
        },
      },
      meetings: {
        agenda: {
          list: {
            queryOptions: () => ({ queryKey: ['meetings', 'agenda'], queryFn: async () => ({ events: [] }) }),
          },
        },
      },
      notes: {
        key: () => ['notes'],
        meetingHandoffState: { key: () => ['notes', 'meetingHandoffState'] },
        todos: {
          list: {
            queryOptions: () => ({ queryKey: ['notes', 'todos', 'list'], queryFn: async () => [] }),
          },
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

const { MeetingActionTimebox, formatScheduledTimeboxLabel } = await import('../src/components/meeting-action-timebox.tsx');

const MEETING_A = '11111111-1111-4111-8111-111111111111';
const MEETING_B = '11111111-1111-4111-8111-111111111199';
const ITEM_A = '22222222-2222-4222-8222-222222222222';
const ITEM_B = '22222222-2222-4222-8222-222222222299';
const TODO_A = '33333333-3333-4333-8333-333333333333';
const CAL_A = '44444444-4444-4444-8444-444444444444';

function makeScheduledTodo(overrides: Partial<NoteMeetingHandoffActionItemTodo> = {}): NoteMeetingHandoffActionItemTodo {
  return {
    actionItemId: ITEM_A,
    todoId: TODO_A,
    revision: 2,
    status: 'open',
    dueOn: '2027-06-08',
    dueTime: '09:30',
    durationMinutes: 60,
    timeZone: 'Asia/Ho_Chi_Minh',
    calendarEventId: CAL_A,
    ...overrides,
  };
}

function renderBox(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('My Work calendar deep-link helpers (#8659)', () => {
  it('builds and parses ?view=calendar&day=YYYY-MM-DD while rejecting malformed or impossible dates', () => {
    expect(buildMyWorkCalendarHref('cong-ty-dos', '2027-06-08')).toBe('/cong-ty-dos/my-work?view=calendar&day=2027-06-08');
    expect(buildMyWorkCalendarHref('cong-ty-dos', 'not-a-day')).toBe('/cong-ty-dos/my-work?view=calendar');
    expect(buildMyWorkCalendarHref('cong-ty-dos', '2027-02-30')).toBe('/cong-ty-dos/my-work?view=calendar');

    expect(parseMyWorkCalendarSearch('?view=calendar&day=2027-06-08')).toEqual({
      openCalendar: true,
      day: '2027-06-08',
    });
    expect(parseMyWorkCalendarSearch('?view=calendar&day=2027-02-30')).toEqual({
      openCalendar: true,
      day: null,
    });
    expect(parseMyWorkCalendarSearch('?bucket=today')).toEqual({
      openCalendar: false,
      day: null,
    });
  });
});

describe('MeetingActionTimebox SSR rendering (#8659)', () => {
  it('renders the Timebox trigger button for an unscheduled action item', () => {
    const html = renderBox(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={null}
        slug="cong-ty-dos"
      />,
      'vi',
    );
    expect(html).toContain('data-testid="timebox-action-item-trigger"');
    expect(html).toContain(viMessages.meetings.results.timebox.button);
    expect(html).not.toContain('data-testid="timebox-action-item-open-calendar"');
  });

  it('renders the scheduled badge and My Work Calendar deep-link when timeboxed', () => {
    const html = renderBox(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={makeScheduledTodo()}
        slug="cong-ty-dos"
      />,
      'vi',
    );
    expect(html).toContain('data-testid="timebox-action-item-badge"');
    expect(html).toContain(formatScheduledTimeboxLabel('2027-06-08', '09:30', 60, 'vi'));
    expect(html).toContain(
      `aria-label="${viMessages.meetings.results.timebox.rescheduleAria}: ${formatScheduledTimeboxLabel('2027-06-08', '09:30', 60, 'vi')}"`,
    );
    // Base UI PopoverTrigger with render prop must produce a single button element (never nested <button><button>).
    expect(html.match(/<button\b/g)?.length).toBe(1);
    expect(html).toContain('data-testid="timebox-action-item-open-calendar"');
    expect(html).toContain('/cong-ty-dos/my-work?view=calendar&amp;day=2027-06-08');
  });

  it('renders a non-editable done badge when the linked personal to-do is done and hides controls for handed_over/cancelled', () => {
    const html = renderBox(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={makeScheduledTodo({ revision: 3, status: 'done' })}
        slug="cong-ty-dos"
      />,
      'en',
    );
    expect(html).toContain('data-testid="timebox-action-item-done"');
    expect(html).toContain(en.meetings.results.timebox.todoDone);
    expect(html).not.toContain('data-testid="timebox-action-item-trigger"');
    expect(html).not.toContain('data-testid="timebox-action-item-badge"');

    const handedOverHtml = renderBox(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={{
          actionItemId: ITEM_A,
          todoId: TODO_A,
          revision: 3,
          status: 'handed_over',
          dueOn: null,
          dueTime: null,
          durationMinutes: null,
          timeZone: 'Asia/Ho_Chi_Minh',
          calendarEventId: null,
        }}
        slug="cong-ty-dos"
      />,
      'vi',
    );
    expect(handedOverHtml).toBe('');
  });

  it('keeps EN and VI timebox i18n keys in strict parity', () => {
    expect(Object.keys(en.meetings.results.timebox).sort()).toEqual(
      Object.keys(viMessages.meetings.results.timebox).sort(),
    );
  });
});

describe('MeetingActionTimebox mutation & isolation hardening (#10038)', () => {
  const domHarness = createScopedDomHarness(() => {
    mockState.client.clear();
    mockState.toastCalls.length = 0;
    mockState.fromMeetingActionItem.mockReset();
    mockState.timeblock.mockReset();
    mockState.untimeblock.mockReset();
  });

  beforeEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mockState.toastCalls.length = 0;
    mockState.fromMeetingActionItem.mockReset();
    mockState.timeblock.mockReset();
    mockState.untimeblock.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  function mount(locale: 'vi' | 'en' = 'vi') {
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
            <QueryClientProvider client={mockState.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                {node}
              </IntlProvider>
            </QueryClientProvider>,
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

  it('preserves created to-do when timeblock fails so retry reuses todoId and revision without creating a duplicate', async () => {
    const onTodoUpdated = vi.fn<(next: NoteMeetingHandoffActionItemTodo) => void>();
    const invalidateSpy = vi.spyOn(mockState.client, 'invalidateQueries');

    mockState.fromMeetingActionItem.mockResolvedValueOnce({
      todos: [{ actionItemId: ITEM_A, todoId: TODO_A, revision: 1, created: true }],
    } satisfies TodoFromMeetingActionItemsResult);
    mockState.timeblock
      .mockRejectedValueOnce(new Error('Calendar busy'))
      .mockResolvedValueOnce({
        todoId: TODO_A,
        revision: 2,
        durationMinutes: 30,
        calendarEventId: CAL_A,
      } satisfies TodoTimeblocked);

    const { container, render: renderTree } = mount('vi');
    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        preferredDueOn="2027-06-08"
        savedTodo={null}
        slug="cong-ty-dos"
        onTodoUpdated={onTodoUpdated}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-trigger"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).not.toBeNull();

    // First attempt: step 1 creates the to-do, step 2 fails.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-confirm"]'));
      await flushMicrotasks();
    });

    expect(mockState.fromMeetingActionItem).toHaveBeenCalledTimes(1);
    expect(mockState.timeblock).toHaveBeenCalledTimes(1);
    expect(mockState.timeblock.mock.calls[0]?.[0]).toMatchObject({
      todoId: TODO_A,
      revision: 1,
    });
    expect(onTodoUpdated).toHaveBeenCalledTimes(1);
    expect(onTodoUpdated.mock.calls[0]?.[0]).toMatchObject({
      actionItemId: ITEM_A,
      todoId: TODO_A,
      revision: 1,
      status: 'open',
      dueOn: null,
      dueTime: null,
      durationMinutes: null,
      calendarEventId: null,
    });
    expect(
      invalidateSpy.mock.calls.some(([filter]) => JSON.stringify(filter?.queryKey) === JSON.stringify(['notes'])),
    ).toBe(true);
    expect(
      invalidateSpy.mock.calls.some(
        ([filter]) => JSON.stringify(filter?.queryKey) === JSON.stringify(['notes', 'meetingHandoffState']),
      ),
    ).toBe(true);
    // Popover stays open and shows the step-2 error banner.
    const popoverAfterFail = container.querySelector('[data-testid="timebox-action-item-popover"]');
    expect(popoverAfterFail).not.toBeNull();
    expect(popoverAfterFail?.textContent).toContain('Calendar busy');

    // Retry immediately while savedTodo prop is still null: must skip fromMeetingActionItem and reuse todoId/revision.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-confirm"]'));
      await flushMicrotasks();
    });

    expect(mockState.fromMeetingActionItem).toHaveBeenCalledTimes(1);
    expect(mockState.timeblock).toHaveBeenCalledTimes(2);
    expect(mockState.timeblock.mock.calls[1]?.[0]).toMatchObject({
      todoId: TODO_A,
      revision: 1,
    });
    expect(onTodoUpdated).toHaveBeenCalledTimes(2);
    expect(onTodoUpdated.mock.calls[1]?.[0]).toMatchObject({
      actionItemId: ITEM_A,
      todoId: TODO_A,
      revision: 2,
      calendarEventId: CAL_A,
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="timebox-action-item-badge"]')).not.toBeNull();
  });

  it('resets scoped localOverride and closes the popover when actionItemId or meetingId changes', async () => {
    mockState.fromMeetingActionItem.mockResolvedValueOnce({
      todos: [{ actionItemId: ITEM_A, todoId: TODO_A, revision: 1, created: true }],
    } satisfies TodoFromMeetingActionItemsResult);
    mockState.timeblock.mockResolvedValueOnce({
      todoId: TODO_A,
      revision: 2,
      durationMinutes: 30,
      calendarEventId: CAL_A,
    } satisfies TodoTimeblocked);

    const { container, render: renderTree } = mount('vi');
    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={null}
        slug="cong-ty-dos"
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-trigger"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-confirm"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-badge"]')).not.toBeNull();

    // Reopen popover on Item A, then switch actionItemId to Item B (whose savedTodo is null).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-badge"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).not.toBeNull();

    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_B}
        savedTodo={null}
        slug="cong-ty-dos"
      />,
    );

    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="timebox-action-item-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="timebox-action-item-trigger"]')).not.toBeNull();

    // Switching back to Item A keeps it closed and does not resurrect cleared localOverride.
    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={null}
        slug="cong-ty-dos"
      />,
    );
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="timebox-action-item-badge"]')).toBeNull();

    // Schedule again on MEETING_A:ITEM_A and verify changing meetingId also resets override and closes popover.
    mockState.fromMeetingActionItem.mockResolvedValueOnce({
      todos: [{ actionItemId: ITEM_A, todoId: TODO_A, revision: 1, created: true }],
    } satisfies TodoFromMeetingActionItemsResult);
    mockState.timeblock.mockResolvedValueOnce({
      todoId: TODO_A,
      revision: 2,
      durationMinutes: 30,
      calendarEventId: CAL_A,
    } satisfies TodoTimeblocked);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-trigger"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-confirm"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-badge"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).not.toBeNull();

    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_B}
        actionItemId={ITEM_A}
        savedTodo={null}
        slug="cong-ty-dos"
      />,
    );
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="timebox-action-item-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="timebox-action-item-trigger"]')).not.toBeNull();
  });

  it('drops late in-flight completions on item switch, close-and-reopen, and unmount without corrupting UI state', async () => {
    const deferredSwitch = makeDeferred<TodoTimeblocked>();
    const onTodoUpdatedA = vi.fn();
    const onTodoUpdatedB = vi.fn();
    const invalidateSpy = vi.spyOn(mockState.client, 'invalidateQueries');

    mockState.fromMeetingActionItem.mockResolvedValueOnce({
      todos: [{ actionItemId: ITEM_A, todoId: TODO_A, revision: 1, created: true }],
    } satisfies TodoFromMeetingActionItemsResult);
    mockState.timeblock.mockReturnValueOnce(deferredSwitch.promise);

    const { container, render: renderTree, unmount } = mount('vi');
    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={null}
        slug="cong-ty-dos"
        onTodoUpdated={onTodoUpdatedA}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-trigger"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-confirm"]'));
      await flushMicrotasks();
    });

    // Switch to Item B while Item A's timeblock is still in flight.
    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_B}
        savedTodo={null}
        slug="cong-ty-dos"
        onTodoUpdated={onTodoUpdatedB}
      />,
    );
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).toBeNull();

    // Open Item B's popover: Confirm is not locked by Item A's abandoned mutation.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-trigger"]'));
      await flushMicrotasks();
    });
    const confirmB = container.querySelector('[data-testid="timebox-action-item-confirm"]');
    expect(confirmB?.disabled).toBe(false);

    // Resolve Item A's stale timeblock late: must invalidate cache but never update Item B or close Item B's popover.
    invalidateSpy.mockClear();
    await act(async () => {
      deferredSwitch.resolve({
        todoId: TODO_A,
        revision: 2,
        durationMinutes: 30,
        calendarEventId: CAL_A,
      });
      await flushMicrotasks();
    });

    expect(onTodoUpdatedA).not.toHaveBeenCalled();
    expect(onTodoUpdatedB).not.toHaveBeenCalled();
    expect(mockState.toastCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="timebox-action-item-badge"]')).toBeNull();
    expect(
      invalidateSpy.mock.calls.some(([filter]) => JSON.stringify(filter?.queryKey) === JSON.stringify(['calendar', 'get'])),
    ).toBe(true);

    // Close-and-reopen race on the same item: stale completion must not close the reopened popover.
    const deferredReopen = makeDeferred<TodoTimeblocked>();
    const onTodoUpdatedReopen = vi.fn();
    mockState.timeblock.mockReturnValueOnce(deferredReopen.promise);

    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={makeScheduledTodo()}
        slug="cong-ty-dos"
        onTodoUpdated={onTodoUpdatedReopen}
      />,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-badge"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-confirm"]'));
      await flushMicrotasks();
    });
    // Close then reopen popover before deferredReopen resolves.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-badge"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-badge"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).not.toBeNull();

    // While the prior request for Item A is still in flight after reopen, Confirm and Clear stay locked
    // and clicking Confirm again must not fire a second concurrent RPC.
    const timeblockCountBeforeReopenClick = mockState.timeblock.mock.calls.length;
    const confirmWhileStillInFlight = container.querySelector('[data-testid="timebox-action-item-confirm"]');
    const clearWhileStillInFlight = container.querySelector('[data-testid="timebox-action-item-clear"]');
    expect(confirmWhileStillInFlight?.disabled).toBe(true);
    expect(clearWhileStillInFlight?.disabled).toBe(true);
    await act(async () => {
      clickNode(confirmWhileStillInFlight);
      await flushMicrotasks();
    });
    expect(mockState.timeblock).toHaveBeenCalledTimes(timeblockCountBeforeReopenClick);

    await act(async () => {
      deferredReopen.resolve({
        todoId: TODO_A,
        revision: 3,
        durationMinutes: 60,
        calendarEventId: CAL_A,
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="timebox-action-item-confirm"]')?.disabled).toBe(false);
    expect(onTodoUpdatedReopen).not.toHaveBeenCalled();
    expect(mockState.toastCalls).toHaveLength(0);

    // Unmount race: late completion after unmount does not call onTodoUpdated or throw.
    const deferredUnmount = makeDeferred<TodoUntimeblocked>();
    const onTodoUpdatedUnmount = vi.fn();
    mockState.untimeblock.mockReturnValueOnce(deferredUnmount.promise);

    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={makeScheduledTodo()}
        slug="cong-ty-dos"
        onTodoUpdated={onTodoUpdatedUnmount}
      />,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-clear"]'));
      await flushMicrotasks();
    });
    await unmount();

    invalidateSpy.mockClear();
    await act(async () => {
      deferredUnmount.resolve({
        todoId: TODO_A,
        revision: 4,
        clearedDueTime: true,
      });
      await flushMicrotasks();
    });

    expect(onTodoUpdatedUnmount).not.toHaveBeenCalled();
    expect(mockState.toastCalls).toHaveLength(0);
    expect(
      invalidateSpy.mock.calls.some(([filter]) => JSON.stringify(filter?.queryKey) === JSON.stringify(['notes'])),
    ).toBe(true);
  });

  it('does not bleed partial-failure created to-do or error onto another item when switching mid-flight', async () => {
    const deferredTimeblock = makeDeferred<TodoTimeblocked>();
    const onTodoUpdatedA = vi.fn();
    const onTodoUpdatedB = vi.fn();
    const invalidateSpy = vi.spyOn(mockState.client, 'invalidateQueries');

    mockState.fromMeetingActionItem.mockResolvedValueOnce({
      todos: [{ actionItemId: ITEM_A, todoId: TODO_A, revision: 1, created: true }],
    } satisfies TodoFromMeetingActionItemsResult);
    mockState.timeblock.mockReturnValueOnce(deferredTimeblock.promise);

    const { container, render: renderTree } = mount('vi');
    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={null}
        slug="cong-ty-dos"
        onTodoUpdated={onTodoUpdatedA}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-trigger"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-confirm"]'));
      await flushMicrotasks();
    });
    expect(mockState.fromMeetingActionItem).toHaveBeenCalledTimes(1);
    expect(mockState.timeblock).toHaveBeenCalledTimes(1);

    // Switch to Item B while step 2 (timeblock) is still pending, and open Item B's popover.
    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_B}
        savedTodo={null}
        slug="cong-ty-dos"
        onTodoUpdated={onTodoUpdatedB}
      />,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-trigger"]'));
      await flushMicrotasks();
    });

    invalidateSpy.mockClear();
    await act(async () => {
      deferredTimeblock.reject(new Error('Item A step-2 failure'));
      await flushMicrotasks();
    });

    expect(onTodoUpdatedA).not.toHaveBeenCalled();
    expect(onTodoUpdatedB).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')?.textContent).not.toContain(
      'Item A step-2 failure',
    );
    expect(
      invalidateSpy.mock.calls.some(([filter]) => JSON.stringify(filter?.queryKey) === JSON.stringify(['notes'])),
    ).toBe(true);
    expect(
      invalidateSpy.mock.calls.some(
        ([filter]) => JSON.stringify(filter?.queryKey) === JSON.stringify(['notes', 'meetingHandoffState']),
      ),
    ).toBe(true);
  });

  it('blocks rapid double-clicks on Confirm and Clear, disables Clear while pending, and clears sibling errors', async () => {
    const deferredConfirm = makeDeferred<TodoFromMeetingActionItemsResult>();
    mockState.fromMeetingActionItem.mockReturnValueOnce(deferredConfirm.promise);
    mockState.timeblock.mockResolvedValueOnce({
      todoId: TODO_A,
      revision: 2,
      durationMinutes: 30,
      calendarEventId: CAL_A,
    } satisfies TodoTimeblocked);

    const { container, render: renderTree } = mount('vi');
    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={null}
        slug="cong-ty-dos"
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-trigger"]'));
      await flushMicrotasks();
    });

    // Two synchronous clicks on Confirm before React re-renders: inFlightRef blocks the second RPC.
    await act(async () => {
      const confirmBtn = container.querySelector('[data-testid="timebox-action-item-confirm"]');
      clickNode(confirmBtn);
      clickNode(confirmBtn);
      await flushMicrotasks();
    });
    expect(mockState.fromMeetingActionItem).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="timebox-action-item-confirm"]')?.disabled).toBe(true);

    await act(async () => {
      deferredConfirm.resolve({
        todos: [{ actionItemId: ITEM_A, todoId: TODO_A, revision: 1, created: true }],
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).toBeNull();

    // Now test scheduled item: rapid double-clicks on Clear + concurrent Confirm click.
    const deferredClear = makeDeferred<TodoUntimeblocked>();
    mockState.untimeblock.mockReturnValueOnce(deferredClear.promise);

    await renderTree(
      <MeetingActionTimebox
        meetingId={MEETING_A}
        actionItemId={ITEM_A}
        savedTodo={makeScheduledTodo()}
        slug="cong-ty-dos"
      />,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-badge"]'));
      await flushMicrotasks();
    });

    await act(async () => {
      const clearBtn = container.querySelector('[data-testid="timebox-action-item-clear"]');
      const confirmBtn = container.querySelector('[data-testid="timebox-action-item-confirm"]');
      clickNode(clearBtn);
      clickNode(clearBtn);
      clickNode(confirmBtn);
      await flushMicrotasks();
    });
    expect(mockState.untimeblock).toHaveBeenCalledTimes(1);
    expect(mockState.timeblock).toHaveBeenCalledTimes(1); // Only the earlier unscheduled test's call.

    // Both Clear and Confirm buttons are disabled while clearMutation is pending.
    const clearPendingBtn = container.querySelector('[data-testid="timebox-action-item-clear"]');
    const confirmDuringClearBtn = container.querySelector('[data-testid="timebox-action-item-confirm"]');
    expect(clearPendingBtn?.disabled).toBe(true);
    expect(clearPendingBtn?.getAttribute('data-loading')).toBe('');
    expect(confirmDuringClearBtn?.disabled).toBe(true);

    // Reject Clear so an error banner is shown, then start Confirm and verify Clear's stale error clears immediately.
    await act(async () => {
      deferredClear.reject(new Error('Clear failed'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')?.textContent).toContain('Clear failed');

    const deferredScheduleAfterClearErr = makeDeferred<TodoTimeblocked>();
    mockState.timeblock.mockReturnValueOnce(deferredScheduleAfterClearErr.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-confirm"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')?.textContent).not.toContain('Clear failed');
    expect(container.querySelector('[data-testid="timebox-action-item-clear"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="timebox-action-item-confirm"]')?.disabled).toBe(true);

    // Reject Schedule so its error banner is shown, then start Clear and verify Schedule's stale error clears immediately.
    await act(async () => {
      deferredScheduleAfterClearErr.reject(new Error('Schedule failed'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')?.textContent).toContain('Schedule failed');

    const deferredClearAfterScheduleErr = makeDeferred<TodoUntimeblocked>();
    mockState.untimeblock.mockReturnValueOnce(deferredClearAfterScheduleErr.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="timebox-action-item-clear"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')?.textContent).not.toContain(
      'Schedule failed',
    );

    await act(async () => {
      deferredClearAfterScheduleErr.resolve({
        todoId: TODO_A,
        revision: 5,
        clearedDueTime: true,
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="timebox-action-item-popover"]')).toBeNull();
  });
});
