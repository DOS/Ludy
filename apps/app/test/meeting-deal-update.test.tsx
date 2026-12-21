// SPDX-License-Identifier: AGPL-3.0-only
// The "update the deal" card of a meeting (#4766, #10228): static render checks, helper unit tests, and mounted DOM tests for synchronous Ask/Save ref locks,
// mutual exclusion, manual edit beating late Vy proposals, linked-deal switch reset, nested oRPC error.data.code recovery, safe dueOn parsing, stale propose.data isolation,
// unique useId() DOM IDs, and explicit type="button" attributes.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DealUpdateAnswer, DealUpdateConfirmed, DealUpdateStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { brandName } from '../src/i18n/brand.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

type QueueEntry = { value: unknown } | { error: unknown } | { deferred: { promise: Promise<unknown> } };

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  status: null as DealUpdateStatus | null,
  statusFetchCount: 0,
  calls: [] as { route: string; input: Record<string, unknown> }[],
  queue: {} as Record<string, QueueEntry[]>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'meetings.dealUpdate.status' && state.status !== null) {
                state.statusFetchCount += 1;
                return structuredClone(state.status);
              }
              throw new Error(`not fetched: ${route}`);
            },
          });
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.calls.push({ route, input: structuredClone(input) });
            const next = state.queue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            if (route === 'meetings.dealUpdate.propose') {
              const fallback: DealUpdateAnswer = {
                ai: 'used',
                errorCode: null,
                dealId: state.status?.deal?.id ?? null,
                minutesKey: 'k-vy',
                nextStep: { text: 'Gửi báo giá chính thức', dueOn: '2026-12-25', dueItemTitle: 'Chốt báo giá' },
                note: 'Khách đồng ý điều khoản giao hàng.',
                dropped: 0,
              };
              return fallback;
            }
            if (route === 'meetings.dealUpdate.confirm') {
              const confirmed: DealUpdateConfirmed = {
                dealId: String(input.dealId ?? ''),
                taskId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a99',
                noteSaved: input.note !== null && input.note !== undefined,
                remindersClosed: 1,
              };
              return confirmed;
            }
            return {};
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

const { DroppedHint, MeetingDealUpdate, SaveWill, extractErrorCodes, formatDueDate } = await import('../src/components/meeting-deal-update.tsx');

const MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const DEAL_A = { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c', title: 'Hợp đồng cà phê', stage: 'Đàm phán' };
const DEAL_B = { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d', title: 'Hợp đồng trà xanh', stage: 'Chốt giá' };

const STATUS: DealUpdateStatus = {
  meetingId: MEETING,
  available: true,
  enabled: true,
  reason: null,
  deal: DEAL_A,
  minutesKey: 'k1',
  orgVisible: true,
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

function nestedOrpcError(code: string, message: string, outerCode = 'CONFLICT'): Error {
  return Object.assign(new Error(message), { code: outerCode, data: { code } });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function click(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected a field');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function render(status: DealUpdateStatus, locale: 'en' | 'vi' = 'en') {
  state.client.setQueryData(['meetings', 'dealUpdate', 'status'], status);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingDealUpdate meetingId={MEETING} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingDealUpdate', () => {
  beforeEach(() => {
    state.client.clear();
    state.status = null;
    state.statusFetchCount = 0;
    state.calls.length = 0;
    state.queue = {};
  });

  it('shows nothing when there is no deal, no published minutes or the deal is closed', () => {
    for (const reason of ['no_deal', 'no_minutes', 'deal_closed', 'not_recorder'] as const) {
      expect(render({ ...STATUS, available: false, enabled: false, reason, deal: null, minutesKey: null, orgVisible: false }), reason).toBe('');
    }
  });

  it('names the deal, offers Vy and the two fields, and keeps Save disabled until there is a text', () => {
    const html = render(STATUS);
    expect(html).toContain('data-testid="meeting-deal-update"');
    expect(html).toContain('Hợp đồng cà phê');
    expect(html).toContain(en.meetings.dealUpdate.ask);
    expect(html).toContain(en.meetings.dealUpdate.step);
    expect(html).toContain(en.meetings.dealUpdate.note);
    expect(html).toMatch(/<button[^>]*disabled[^>]*data-testid="deal-update-save"|<button[^>]*data-testid="deal-update-save"[^>]*disabled/u);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*data-testid="deal-update-ask"|<button[^>]*data-testid="deal-update-ask"[^>]*type="button"/u);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*data-testid="deal-update-save"|<button[^>]*data-testid="deal-update-save"[^>]*type="button"/u);
    // Nothing to read yet, so no "I have read it" box.
    expect(html).not.toContain('data-testid="deal-update-read"');
  });

  it('works with Vy off: no ask button, the reason, and the same two fields', () => {
    const html = render({ ...STATUS, enabled: false, reason: 'off' });
    expect(html).not.toContain('data-testid="deal-update-ask"');
    expect(html).toContain(en.meetings.dealUpdate.state.off);
    expect(html).toContain('data-testid="deal-update-save"');
    expect(html).toContain(en.meetings.dealUpdate.step);
  });

  it('an attendees-only meeting shows the audience box and keeps Save disabled until it is ticked; an org-wide meeting shows none (#6109)', () => {
    const closed = render({ ...STATUS, orgVisible: false });
    expect(closed).toContain('data-testid="deal-update-audience"');
    expect(closed).toContain(en.meetings.dealUpdate.audience);
    expect(closed).toMatch(/<button[^>]*disabled[^>]*data-testid="deal-update-save"|<button[^>]*data-testid="deal-update-save"[^>]*disabled/u);
    expect(render(STATUS)).not.toContain('data-testid="deal-update-audience"');
    expect(render({ ...STATUS, orgVisible: false }, 'vi')).toContain(viMessages.meetings.dealUpdate.audience);
  });

  it('says before the click what a save does: the task, where the note goes, and the reminders it closes (#7186)', () => {
    const view = (node: ReactNode, locale: 'en' | 'vi' = 'en') =>
      renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {node}
        </IntlProvider>,
      );
    // The catalog is filled with the product name at runtime ({brand}), so the raw message is compared after the same fill.
    const filled = (message: string) => message.replaceAll('{brand}', brandName());
    const both = view(<SaveWill step note />);
    expect(both).toContain('data-testid="deal-update-will"');
    expect(both).toContain(filled(en.meetings.dealUpdate.saveWill.both));
    expect(both).toContain(filled(en.meetings.dealUpdate.saveWill.reminders));
    expect(view(<SaveWill step note={false} />)).toContain(filled(en.meetings.dealUpdate.saveWill.step));
    // A note alone becomes a task of its own with fixed words for the title, and the screen names it (the quotes are escaped in markup).
    const noteOnly = view(<SaveWill step={false} note />);
    expect(noteOnly).toContain('Ghi chú sau cuộc họp');
    expect(noteOnly).toContain(filled(en.meetings.dealUpdate.saveWill.reminders));
    // Nothing to save, nothing said.
    expect(view(<SaveWill step={false} note={false} />)).toBe('');
    expect(view(<SaveWill step note />, 'vi')).toContain(filled(viMessages.meetings.dealUpdate.saveWill.both));
    expect(both).not.toContain('{brand}');
    // The card shows it only once there is a text: the empty form says nothing about a save.
    expect(render(STATUS)).not.toContain('data-testid="deal-update-will"');
  });

  it("says how many parts of Vy's answer the checks removed, in both languages, and nothing when none (#7186)", () => {
    const view = (count: number, locale: 'en' | 'vi') =>
      renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <DroppedHint count={count} />
        </IntlProvider>,
      );
    expect(view(1, 'en')).toContain('data-testid="deal-update-dropped"');
    expect(view(1, 'en')).toContain('The checks removed 1 part that Vy wrote');
    expect(view(2, 'en')).toContain('The checks removed 2 parts that Vy wrote');
    expect(view(2, 'vi')).toContain('Các kiểm tra đã bỏ 2 phần Vy viết');
    expect(view(0, 'en')).toBe('');
  });

  it('reads in Vietnamese', () => {
    const html = render(STATUS, 'vi');
    expect(html).toContain(viMessages.meetings.dealUpdate.step);
    expect(html).toContain(viMessages.meetings.dealUpdate.save);
  });

  it('validates strict YYYY-MM-DD calendar dates in formatDueDate without throwing RangeError', () => {
    expect(formatDueDate('2026-12-25', 'en')).not.toBeNull();
    expect(formatDueDate('2024-02-29', 'en')).not.toBeNull();
    expect(formatDueDate('2026-02-29', 'en')).toBeNull();
    expect(formatDueDate('2026-02-30', 'en')).toBeNull();
    expect(formatDueDate('2026-04-31', 'vi')).toBeNull();
    expect(formatDueDate('2026-13-01', 'en')).toBeNull();
    expect(formatDueDate('2026-02-10T00:00:00Z', 'en')).toBeNull();
    expect(formatDueDate('not-a-date', 'en')).toBeNull();
    expect(formatDueDate('', 'en')).toBeNull();
  });

  it('extracts both direct error.code and nested oRPC error.data.code', () => {
    expect(extractErrorCodes({ code: 'STALE_DEAL_UPDATE' })).toEqual(['STALE_DEAL_UPDATE']);
    expect(extractErrorCodes({ data: { code: 'DEAL_UPDATE_AUDIENCE_UNCONFIRMED' } })).toEqual(['DEAL_UPDATE_AUDIENCE_UNCONFIRMED']);
    expect(extractErrorCodes(nestedOrpcError('STALE_DEAL_UPDATE', 'stale'))).toEqual(['STALE_DEAL_UPDATE', 'CONFLICT']);
    expect(extractErrorCodes(null)).toEqual([]);
    expect(extractErrorCodes('boom')).toEqual([]);
  });
});

describe('MeetingDealUpdate mounted guards (#10228)', () => {
  const dom = createScopedDomHarness(() => {
    state.client.clear();
    state.status = null;
    state.statusFetchCount = 0;
    state.calls.length = 0;
    state.queue = {};
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  function mount() {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    const renderNode = async (node: ReactNode, locale: 'en' | 'vi' = 'en') => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
              {node}
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flush();
      });
    };
    const q = (sel: string) => {
      const parts = /^(\[[^\]]+\]) (\[.+\])$/.exec(sel);
      if (!parts) return container.querySelector(sel);
      return container.querySelector(parts[1]!)?.querySelector(parts[2]!) ?? null;
    };
    const act$ = async (fn: () => void | Promise<void>) => {
      await act(async () => {
        await fn();
        await flush();
      });
    };
    const proposeCalls = () => state.calls.filter((c) => c.route === 'meetings.dealUpdate.propose');
    const confirmCalls = () => state.calls.filter((c) => c.route === 'meetings.dealUpdate.confirm');
    return { container, root, render: renderNode, q, act: act$, proposeCalls, confirmCalls };
  }

  it('blocks rapid double-clicks on Ask and Save, snapshots payload, and mutually disables controls while pending', async () => {
    state.status = { ...STATUS };
    const m = mount();
    await m.render(<MeetingDealUpdate meetingId={MEETING} />);

    // Rapid double-click on Ask before React re-renders fires at most one propose call and disables Save while pending.
    const proposeDeferred = deferred<DealUpdateAnswer>();
    state.queue['meetings.dealUpdate.propose'] = [{ deferred: proposeDeferred }];
    await m.act(() => {
      click(m.q('[data-testid="deal-update-ask"]'));
      click(m.q('[data-testid="deal-update-ask"]'));
    });
    expect(m.proposeCalls()).toHaveLength(1);
    expect(m.q('[data-testid="deal-update-ask"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="deal-update-save"]')?.disabled).toBe(true);

    await m.act(() => {
      proposeDeferred.resolve({
        ai: 'used',
        errorCode: null,
        dealId: DEAL_A.id,
        minutesKey: 'k-vy-1',
        nextStep: { text: 'Gửi hợp đồng bản cuối', dueOn: '2026-12-25', dueItemTitle: 'Ký hợp đồng' },
        note: 'Đã thống nhất lịch giao hàng.',
        dropped: 0,
      });
    });

    expect(m.q('[data-testid="deal-update-step"]')?.value).toBe('Gửi hợp đồng bản cuối');
    expect(m.q('[data-testid="deal-update-save"]')?.disabled).toBe(true);
    await m.act(() => click(m.q('[data-testid="deal-update-read"] [role="checkbox"]')));
    expect(m.q('[data-testid="deal-update-save"]')?.disabled).toBe(false);

    // Rapid double-click on Save before React re-renders fires at most one confirm call and locks all form controls while pending.
    const saveDeferred = deferred<DealUpdateConfirmed>();
    state.queue['meetings.dealUpdate.confirm'] = [{ deferred: saveDeferred }];
    await m.act(() => {
      click(m.q('[data-testid="deal-update-save"]'));
      click(m.q('[data-testid="deal-update-save"]'));
    });
    expect(m.confirmCalls()).toHaveLength(1);
    expect(m.q('[data-testid="deal-update-save"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="deal-update-ask"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="deal-update-clear"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="deal-update-step"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="deal-update-note"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="deal-update-read"] [role="checkbox"]')?.disabled).toBe(true);

    // Clicking Ask while save is pending must not trigger a Vy request.
    await m.act(() => click(m.q('[data-testid="deal-update-ask"]')));
    expect(m.proposeCalls()).toHaveLength(1);

    const savedInput = m.confirmCalls()[0]!.input;
    expect(savedInput.meetingId).toBe(MEETING);
    expect(savedInput.dealId).toBe(DEAL_A.id);
    expect(savedInput.minutesKey).toBe('k-vy-1');
    expect(savedInput.nextStep).toEqual({ text: 'Gửi hợp đồng bản cuối', dueOn: '2026-12-25' });
    expect(savedInput.note).toBe('Đã thống nhất lịch giao hàng.');

    await m.act(() => {
      saveDeferred.resolve({
        dealId: DEAL_A.id,
        taskId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a88',
        noteSaved: true,
        remindersClosed: 1,
      });
    });

    expect(m.q('[data-testid="deal-update-step"]')?.value).toBe('');
    expect(m.q('[data-testid="deal-update-note"]')?.value).toBe('');
    expect(m.q('[data-testid="deal-update-state"]')?.textContent).toContain(en.meetings.dealUpdate.saved);
    await act(async () => m.root.unmount());
  });

  it('prevents a late Vy proposal from clobbering manual edits or leaking stale dropped/tooLong notices', async () => {
    state.status = { ...STATUS };
    const m = mount();
    await m.render(<MeetingDealUpdate meetingId={MEETING} />);

    // First Vy run succeeds cleanly with a draft.
    const pending = deferred<DealUpdateAnswer>();
    state.queue['meetings.dealUpdate.propose'] = [{ deferred: pending }];
    await m.act(() => click(m.q('[data-testid="deal-update-ask"]')));
    expect(m.q('[data-testid="deal-update-save"]')?.disabled).toBe(true);

    // User types a manual step before Vy resolves; this bumps proposeEpochRef.
    await m.act(() => setValue(m.q('[data-testid="deal-update-step"]'), 'Gọi lại anh Nam thứ Hai'));
    expect(m.q('[data-testid="deal-update-step"]')?.value).toBe('Gọi lại anh Nam thứ Hai');

    // Late Vy proposal resolves with dropped parts and different text: it must not overwrite manual text or leak notices.
    await m.act(() => {
      pending.resolve({
        ai: 'used',
        errorCode: null,
        dealId: DEAL_A.id,
        minutesKey: 'k-late',
        nextStep: { text: 'Vy stale text', dueOn: '2026-12-30', dueItemTitle: 'Late item' },
        note: 'Vy stale note',
        dropped: 2,
      });
    });

    expect(m.q('[data-testid="deal-update-step"]')?.value).toBe('Gọi lại anh Nam thứ Hai');
    expect(m.q('[data-testid="deal-update-note"]')?.value).toBe('');
    expect(m.q('[data-testid="deal-update-read"]')).toBeNull();
    expect(m.q('[data-testid="deal-update-dropped"]')).toBeNull();
    expect(m.q('[data-testid="deal-update-state"]')?.textContent?.trim()).toBe('');

    // Saving uses the manual step and status minutesKey, not the discarded Vy proposalKey.
    expect(m.q('[data-testid="deal-update-save"]')?.disabled).toBe(false);
    await m.act(() => click(m.q('[data-testid="deal-update-save"]')));
    expect(m.confirmCalls()).toHaveLength(1);
    expect(m.confirmCalls()[0]!.input.minutesKey).toBe('k1');
    expect(m.confirmCalls()[0]!.input.nextStep).toEqual({ text: 'Gọi lại anh Nam thứ Hai', dueOn: null });

    // A superseded run that returns DEAL_UPDATE_TOO_LONG must not leak tooLong over a clean run or cleared draft.
    state.queue['meetings.dealUpdate.propose'] = [
      {
        value: {
          ai: 'used',
          errorCode: null,
          dealId: DEAL_A.id,
          minutesKey: 'k-ok',
          nextStep: { text: 'Bước từ Vy', dueOn: null, dueItemTitle: null },
          note: null,
          dropped: 1,
        } satisfies DealUpdateAnswer,
      },
    ];
    await m.act(() => click(m.q('[data-testid="deal-update-ask"]')));
    expect(m.q('[data-testid="deal-update-dropped"]')).not.toBeNull();

    // Clear draft wipes droppedCount and state cleanly even though propose.data still existed in React Query.
    await m.act(() => click(m.q('[data-testid="deal-update-clear"]')));
    expect(m.q('[data-testid="deal-update-dropped"]')).toBeNull();
    expect(m.q('[data-testid="deal-update-state"]')?.textContent?.trim()).toBe('');

    const tooLongDeferred = deferred<DealUpdateAnswer>();
    state.queue['meetings.dealUpdate.propose'] = [{ deferred: tooLongDeferred }];
    await m.act(() => click(m.q('[data-testid="deal-update-ask"]')));
    await m.act(() => setValue(m.q('[data-testid="deal-update-note"]'), 'Tự nhập ghi chú'));
    await m.act(() => {
      tooLongDeferred.resolve({
        ai: 'failed',
        errorCode: 'DEAL_UPDATE_TOO_LONG',
        dealId: DEAL_A.id,
        minutesKey: null,
        nextStep: null,
        note: null,
        dropped: 0,
      });
    });
    expect(m.q('[data-testid="deal-update-state"]')?.textContent).not.toContain(en.meetings.dealUpdate.tooLong);
    await act(async () => m.root.unmount());
  });

  it('resets all draft fields, checkboxes, and idempotencyKey when the linked deal changes on the same meeting', async () => {
    state.status = { ...STATUS, deal: DEAL_A, orgVisible: false };
    const m = mount();
    await m.render(<MeetingDealUpdate meetingId={MEETING} />);

    await m.act(() => setValue(m.q('[data-testid="deal-update-step"]'), 'Bước của cơ hội A'));
    await m.act(() => setValue(m.q('[data-testid="deal-update-note"]'), 'Ghi chú của cơ hội A'));
    await m.act(() => click(m.q('[data-testid="deal-update-audience"] [role="checkbox"]')));
    expect(m.q('[data-testid="deal-update-audience"] [role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');

    // Trigger a failing save on Deal A to observe its idempotencyKey.
    state.queue['meetings.dealUpdate.confirm'] = [{ error: new Error('network hiccup') }];
    await m.act(() => click(m.q('[data-testid="deal-update-save"]')));
    const dealAKey = m.confirmCalls()[0]!.input.idempotencyKey;
    expect(typeof dealAKey).toBe('string');

    // Switch linked deal from Deal A to Deal B on the same meeting and refetch status.
    state.status = { ...STATUS, deal: DEAL_B, minutesKey: 'k2', orgVisible: false };
    await m.act(async () => {
      await state.client.refetchQueries();
    });

    // DealUpdateCard remounted under key `${meetingId}:${dealId}`: all fields and checkboxes are reset.
    expect(m.container.textContent).toContain(DEAL_B.title);
    expect(m.q('[data-testid="deal-update-step"]')?.value).toBe('');
    expect(m.q('[data-testid="deal-update-note"]')?.value).toBe('');
    expect(m.q('[data-testid="deal-update-audience"] [role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');
    expect(m.container.textContent).not.toContain('network hiccup');

    await m.act(() => setValue(m.q('[data-testid="deal-update-step"]'), 'Bước của cơ hội B'));
    await m.act(() => click(m.q('[data-testid="deal-update-audience"] [role="checkbox"]')));
    await m.act(() => click(m.q('[data-testid="deal-update-save"]')));
    const dealBCall = m.confirmCalls()[1]!.input;
    expect(dealBCall.dealId).toBe(DEAL_B.id);
    expect(dealBCall.nextStep).toEqual({ text: 'Bước của cơ hội B', dueOn: null });
    expect(dealBCall.idempotencyKey).not.toBe(dealAKey);
    await act(async () => m.root.unmount());
  });

  it('handles nested oRPC error.data.code for STALE_DEAL_UPDATE and DEAL_UPDATE_AUDIENCE_UNCONFIRMED, rotating idempotencyKey and clearing errors on edit', async () => {
    state.status = { ...STATUS, minutesKey: 'k1', orgVisible: true };
    const m = mount();
    await m.render(<MeetingDealUpdate meetingId={MEETING} />);

    // Vy proposes using k-vy-stale; user reviews it.
    state.queue['meetings.dealUpdate.propose'] = [
      {
        value: {
          ai: 'used',
          errorCode: null,
          dealId: DEAL_A.id,
          minutesKey: 'k-vy-stale',
          nextStep: { text: 'Bước đã cũ', dueOn: '2026-12-20', dueItemTitle: 'Hạn cũ' },
          note: 'Ghi chú từ Vy',
          dropped: 0,
        } satisfies DealUpdateAnswer,
      },
    ];
    await m.act(() => click(m.q('[data-testid="deal-update-ask"]')));
    await m.act(() => click(m.q('[data-testid="deal-update-read"] [role="checkbox"]')));
    expect(m.q('[data-testid="deal-update-due"]')).not.toBeNull();

    // Confirm fails with nested oRPC error.data.code = STALE_DEAL_UPDATE; refetch returns fresh minutesKey k2.
    const fetchesBeforeStale = state.statusFetchCount;
    state.status = { ...STATUS, minutesKey: 'k2', orgVisible: true };
    state.queue['meetings.dealUpdate.confirm'] = [{ error: nestedOrpcError('STALE_DEAL_UPDATE', 'minutes changed') }];
    await m.act(() => click(m.q('[data-testid="deal-update-save"]')));

    expect(state.statusFetchCount).toBeGreaterThan(fetchesBeforeStale);
    expect(m.container.textContent).toContain('minutes changed');
    // Stale Vy metadata cleared while preserving the user's text on screen.
    expect(m.q('[data-testid="deal-update-read"]')).toBeNull();
    expect(m.q('[data-testid="deal-update-due"]')).toBeNull();
    expect(m.q('[data-testid="deal-update-step"]')?.value).toBe('Bước đã cũ');

    // Saving again without editing uses the refreshed minutesKey (k2) and a rotated idempotencyKey.
    const staleKey = m.confirmCalls()[0]!.input.idempotencyKey;
    const fetchesBeforeAudience = state.statusFetchCount;
    state.status = { ...STATUS, minutesKey: 'k2', orgVisible: false };
    state.queue['meetings.dealUpdate.confirm'] = [{ error: nestedOrpcError('DEAL_UPDATE_AUDIENCE_UNCONFIRMED', 'audience confirmation required') }];
    await m.act(() => click(m.q('[data-testid="deal-update-save"]')));

    const secondCall = m.confirmCalls()[1]!.input;
    expect(secondCall.minutesKey).toBe('k2');
    expect(secondCall.idempotencyKey).not.toBe(staleKey);
    expect(state.statusFetchCount).toBeGreaterThan(fetchesBeforeAudience);
    // Refetch revealed orgVisible: false, so the audience checkbox is now shown and Save is blocked until ticked.
    expect(m.q('[data-testid="deal-update-audience"]')).not.toBeNull();
    expect(m.q('[data-testid="deal-update-save"]')?.disabled).toBe(true);
    expect(m.container.textContent).toContain('audience confirmation required');

    // Ticking the audience box calls touch() and clears the stale save error.
    await m.act(() => click(m.q('[data-testid="deal-update-audience"] [role="checkbox"]')));
    expect(m.container.textContent).not.toContain('audience confirmation required');
    expect(m.q('[data-testid="deal-update-save"]')?.disabled).toBe(false);

    // Propose error is also cleared on user edit (touch).
    state.queue['meetings.dealUpdate.propose'] = [{ error: new Error('vy temporary failure') }];
    await m.act(() => click(m.q('[data-testid="deal-update-ask"]')));
    expect(m.container.textContent).toContain('vy temporary failure');
    await m.act(() => setValue(m.q('[data-testid="deal-update-note"]'), 'Ghi chú mới sau khi sửa'));
    expect(m.container.textContent).not.toContain('vy temporary failure');
    await act(async () => m.root.unmount());
  });

  it('handles invalid calendar dueOn without crashing, omitting the due line and dropping invalid dueOn on save', async () => {
    state.status = { ...STATUS };
    const m = mount();
    await m.render(<MeetingDealUpdate meetingId={MEETING} />);

    state.queue['meetings.dealUpdate.propose'] = [
      {
        value: {
          ai: 'used',
          errorCode: null,
          dealId: DEAL_A.id,
          minutesKey: 'k-invalid-date',
          nextStep: { text: 'Gửi hợp đồng', dueOn: '2026-02-30', dueItemTitle: 'Hạn lỗi' },
          note: null,
          dropped: 0,
        } satisfies DealUpdateAnswer,
      },
    ];
    await m.act(() => click(m.q('[data-testid="deal-update-ask"]')));

    expect(m.q('[data-testid="deal-update-step"]')?.value).toBe('Gửi hợp đồng');
    expect(m.q('[data-testid="deal-update-due"]')).toBeNull();

    await m.act(() => click(m.q('[data-testid="deal-update-read"] [role="checkbox"]')));
    await m.act(() => click(m.q('[data-testid="deal-update-save"]')));
    expect(m.confirmCalls()[0]!.input.nextStep).toEqual({ text: 'Gửi hợp đồng', dueOn: null });
    await act(async () => m.root.unmount());
  });

  it('scopes DOM IDs uniquely with useId(), links labels and aria-describedby, and sets type="button" on all buttons', async () => {
    state.status = { ...STATUS };
    const m = mount();
    await m.render(
      <>
        <MeetingDealUpdate meetingId={MEETING} />
        <MeetingDealUpdate meetingId={MEETING} />
      </>,
    );

    const cards = m.container.querySelectorAll('[data-testid="meeting-deal-update"]');
    expect(cards).toHaveLength(2);
    const [cardA, cardB] = cards;
    expect(cardA).toBeDefined();
    expect(cardB).toBeDefined();

    const stepA = cardA!.querySelector('[data-testid="deal-update-step"]')!;
    const stepB = cardB!.querySelector('[data-testid="deal-update-step"]')!;
    const noteA = cardA!.querySelector('[data-testid="deal-update-note"]')!;
    const noteB = cardB!.querySelector('[data-testid="deal-update-note"]')!;
    const whyA = cardA!.querySelector('[data-testid="deal-update-why"]')!;
    const whyB = cardB!.querySelector('[data-testid="deal-update-why"]')!;
    const stepCountA = cardA!.querySelector('[data-testid="deal-update-step-count"]')!;
    const noteCountA = cardA!.querySelector('[data-testid="deal-update-note-count"]')!;

    expect(stepA.id).not.toBe('');
    expect(stepA.id).not.toBe(stepB.id);
    expect(noteA.id).not.toBe(noteB.id);
    expect(whyA.id).not.toBe(whyB.id);

    const labelsA = cardA!.querySelectorAll('label');
    expect(labelsA[0]?.getAttribute('for')).toBe(stepA.id);
    expect(labelsA[1]?.getAttribute('for')).toBe(noteA.id);
    expect(stepA.getAttribute('aria-describedby')).toBe(stepCountA.id);
    expect(noteA.getAttribute('aria-describedby')).toBe(noteCountA.id);
    expect(cardA!.querySelector('[data-testid="deal-update-save"]')?.getAttribute('aria-describedby')).toBe(whyA.id);

    // Type a draft so Clear draft button mounts too, then check type="button" on every button.
    await m.act(() => setValue(stepA, 'Kiểm tra nút'));
    for (const testId of ['deal-update-ask', 'deal-update-save', 'deal-update-copy', 'deal-update-clear']) {
      expect(cardA!.querySelector(`[data-testid="${testId}"]`)?.getAttribute('type'), testId).toBe('button');
    }
    await act(async () => m.root.unmount());
  });
});
