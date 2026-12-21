// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for the follow-up email send guards (#10008): the server's ALREADY_SENT for an added address asks the repeat tick before the send opens, an edit drops
// the old refusal, an outsider entered again is ticked again, the form is locked while a send or a Vy text is in flight, and the meeting's own choices, "queued" line and
// reloaded draft never carry over from another meeting or an older load.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FollowupDraft } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000010008';
const MEETING_B = '00000000-0000-4000-8000-000000010009';

type Deferred = { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  drafts: {} as Record<string, unknown>,
  calls: [] as { route: string; input: Record<string, unknown> }[],
  // Each route answers from its queue first (a value, an error to throw, or a deferred to wait on), else a default.
  queue: {} as Record<string, ({ value: unknown } | { error: unknown } | { deferred: { promise: Promise<unknown> } })[]>,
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
            return {
              queryKey: [...path, opts?.input ?? null],
              queryFn: async () => {
                if (route === 'meetings.followup.draft' && state.drafts[meetingId] !== undefined) return structuredClone(state.drafts[meetingId]);
                if (route === 'meetings.followup.noteStatus') return { enabled: true, reason: null };
                throw new Error(`not fetched: ${route}`);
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
            if (route === 'meetings.followup.send') return { queued: 1 };
            if (route === 'meetings.followup.wording') return { ai: 'used', words: { lead: 'Vy lead.', closing: 'Vy closing.' } };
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

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const Ctx = createContext<{ open: boolean; onOpenChange: (next: boolean) => void }>({ open: false, onOpenChange: () => undefined });
  return {
    Dialog: ({ open, onOpenChange, children }: { open: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      h(Ctx.Provider, { value: { open, onOpenChange: onOpenChange ?? (() => undefined) } }, children),
    DialogTrigger: ({ children }: { children?: ReactNode }) => {
      const ctx = useContext(Ctx);
      return h('button', { type: 'button', 'data-testid': 'followup-open', onClick: () => ctx.onOpenChange(true) }, children);
    },
    DialogContent: ({ children }: { children?: ReactNode }) => (useContext(Ctx).open ? h('div', { role: 'dialog' }, children) : null),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

vi.mock('../src/components/meeting-share-check.tsx', () => ({ MeetingShareCheck: () => null }));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { FollowupBody, FollowupForm, MeetingFollowup } = await import('../src/components/meeting-followup.tsx');

const f = en.meetings.followup;

function draftFor(meetingId: string, over: Partial<FollowupDraft> = {}): FollowupDraft {
  return {
    meetingId,
    lang: 'vi',
    org: 'Công ty Tiên Phong',
    factsKey: 'fk-1',
    facts: { summary: 'Chốt báo giá tuần này.', decisions: ['Giữ giá cũ'], items: [] },
    words: { subject: 'Tóm tắt cuộc họp', greeting: 'Xin chào,', lead: 'Cảm ơn mọi người.', closing: 'Cảm ơn.' },
    recipients: [{ kind: 'attendee', id: 'u1', name: 'Chị Lan', email: 'lan@example.test', alreadySent: false }],
    sendsLeft: 2,
    ...over,
  };
}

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

function setValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected a field');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

describe('follow-up email send guards (#10008)', () => {
  const dom = createScopedDomHarness(() => {
    state.client.clear();
    state.calls.length = 0;
    state.queue = {};
    state.drafts = {};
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
    const render = async (node: ReactNode) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en') as never}>
              {node}
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flush();
      });
    };
    // The fake DOM matches one compound selector at a time, so "A B" is read as B inside the first A.
    const q = (sel: string) => {
      const parts = /^(\[[^\]]+\]) (\[.+\])$/.exec(sel);
      if (!parts) return container.querySelector(sel);
      return container.querySelector(parts[1]!)?.querySelector(parts[2]!) ?? null;
    };
    const act$ = async (fn: () => void) => {
      await act(async () => {
        fn();
        await flush();
      });
    };
    const addOutsider = async (address: string) => {
      await act$(() => setValue(q(`input[aria-label="${f.addAddress}"]`), address));
      await act$(() => click(q('[data-testid="followup-add"]')));
    };
    const outsiderBox = () => container.querySelector('[data-testid="followup-outsider"]')?.querySelector('[role="checkbox"]') ?? null;
    const confirmOutsiderBox = () => container.querySelector('[data-testid="followup-outsider"]')?.querySelectorAll('[role="checkbox"]')[1] ?? null;
    const sendCalls = () => state.calls.filter((c) => c.route === 'meetings.followup.send');
    return { container, root, render, q, act: act$, addOutsider, outsiderBox, confirmOutsiderBox, sendCalls };
  }

  it('keeps the send closed after the server says an added address already got the mail, until the repeat tick, and an edit drops that refusal', async () => {
    const m = mount();
    await m.render(<FollowupForm draft={draftFor(MEETING_A)} onSent={() => undefined} />);
    await m.addOutsider('ngoai@example.test');
    await m.act(() => click(m.confirmOutsiderBox()));
    expect(m.q('[data-testid="followup-send"]')?.disabled).toBe(false);

    state.queue['meetings.followup.send'] = [{ error: codeError('ALREADY_SENT', 'already sent to this address') }];
    await m.act(() => click(m.q('[data-testid="followup-send"]')));
    expect(m.sendCalls()).toHaveLength(1);
    // No suggested contact is marked as already sent, yet the server's refusal asks for the tick and keeps the send closed.
    expect(m.q('[data-testid="followup-repeat"]')).not.toBeNull();
    expect(m.container.textContent).toContain('already sent to this address');
    expect(m.q('[data-testid="followup-send"]')?.disabled).toBe(true);
    await m.act(() => click(m.q('[data-testid="followup-send"]')));
    expect(m.sendCalls()).toHaveLength(1);

    // Changing the recipients is a new mail: the old refusal and its tick go away.
    await m.act(() => click(m.q('[data-testid="followup-recipients"] [role="checkbox"]')));
    expect(m.container.textContent).not.toContain('already sent to this address');
    expect(m.q('[data-testid="followup-repeat"]')).toBeNull();

    // Refused again: the tick opens the send and stays shown after another edit, and the next send carries it.
    await m.act(() => click(m.q('[data-testid="followup-recipients"] [role="checkbox"]')));
    state.queue['meetings.followup.send'] = [{ error: codeError('ALREADY_SENT', 'already sent to this address') }];
    await m.act(() => click(m.q('[data-testid="followup-send"]')));
    await m.act(() => click(m.q('[data-testid="followup-repeat"] [role="checkbox"]')));
    expect(m.q('[data-testid="followup-repeat"]')).not.toBeNull();
    expect(m.q('[data-testid="followup-send"]')?.disabled).toBe(false);
    await m.act(() => setValue(m.q('[data-testid="followup-subject"]'), 'Tóm tắt cuộc họp (gửi lại)'));
    expect(m.q('[data-testid="followup-repeat"] [role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    await m.act(() => click(m.q('[data-testid="followup-send"]')));
    const last = m.sendCalls().at(-1)!.input;
    expect(last.confirmRepeat).toBe(true);
    expect(last.idempotencyKey).not.toBe(m.sendCalls()[1]!.input.idempotencyKey);
    await act(async () => m.root.unmount());
  });

  it('ticks an outsider again when it is entered again, and locks the text, recipients, Add and Undo while a send is in flight', async () => {
    const m = mount();
    await m.render(<FollowupForm draft={draftFor(MEETING_A)} onSent={() => undefined} />);
    await m.addOutsider('ngoai@example.test');
    expect(m.outsiderBox()?.getAttribute('aria-checked')).toBe('true');
    await m.act(() => click(m.outsiderBox()));
    expect(m.outsiderBox()?.getAttribute('aria-checked')).toBe('false');
    await m.addOutsider('Ngoai@Example.test');
    expect(m.container.querySelectorAll('[data-testid="followup-outsider"]')).toHaveLength(1);
    expect(m.outsiderBox()?.getAttribute('aria-checked')).toBe('true');
    await m.act(() => click(m.confirmOutsiderBox()));

    // Vy's words, read and ticked, so Undo is on screen when the send starts.
    await m.act(() => click(m.q('[data-testid="followup-wording"]')));
    await m.act(() => click(m.q('[data-testid="followup-review"] [role="checkbox"]')));
    const undo = () => m.container.querySelectorAll('button').find((b) => b.textContent === f.wordingUndo) ?? null;
    expect(undo()?.disabled).toBe(false);

    const pending = deferred();
    state.queue['meetings.followup.send'] = [{ deferred: pending }];
    await m.act(() => click(m.q('[data-testid="followup-send"]')));
    expect(m.q('[data-testid="followup-subject"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="followup-greeting"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="followup-lead"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="followup-closing"]')?.disabled).toBe(true);
    for (const box of (m.q('[data-testid="followup-recipients"]')?.querySelectorAll('[role="checkbox"]') ?? [])) expect(box.disabled).toBe(true);
    expect(m.q(`input[aria-label="${f.addAddress}"]`)?.disabled).toBe(true);
    expect(m.q('[data-testid="followup-add"]')?.disabled).toBe(true);
    expect(undo()?.disabled).toBe(true);
    expect(m.q('[data-testid="followup-review"] [role="checkbox"]')?.disabled).toBe(true);
    // A second click during the send is the same request: no second call.
    await m.act(() => click(m.q('[data-testid="followup-send"]')));
    expect(m.sendCalls()).toHaveLength(1);
    await act(async () => {
      pending.resolve({ queued: 2 });
      await flush();
    });
    await act(async () => m.root.unmount());
  });

  it('locks the text while Vy writes and asks her once on a double click', async () => {
    const m = mount();
    await m.render(<FollowupForm draft={draftFor(MEETING_A)} onSent={() => undefined} />);
    const pending = deferred();
    state.queue['meetings.followup.wording'] = [{ deferred: pending }];
    await m.act(() => click(m.q('[data-testid="followup-wording"]')));
    expect(m.q('[data-testid="followup-lead"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="followup-closing"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="followup-subject"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="followup-send"]')?.disabled).toBe(true);
    await m.act(() => click(m.q('[data-testid="followup-wording"]')));
    expect(state.calls.filter((c) => c.route === 'meetings.followup.wording')).toHaveLength(1);
    await act(async () => {
      pending.resolve({ ai: 'used', words: { lead: 'Vy lead.', closing: 'Vy closing.' } });
      await flush();
    });
    expect(m.q('[data-testid="followup-lead"]')?.disabled).toBe(false);
    expect(m.q('[data-testid="followup-lead"]')?.value).toBe('Vy lead.');
    await act(async () => m.root.unmount());
  });

  it('drops the "queued" line when another meeting is shown', async () => {
    state.drafts[MEETING_A] = draftFor(MEETING_A);
    const m = mount();
    await m.render(<MeetingFollowup meetingId={MEETING_A} />);
    await m.act(() => click(m.q('[data-testid="followup-open"]')));
    expect(m.q('[data-testid="followup-form"]')).not.toBeNull();
    await m.act(() => click(m.q('[data-testid="followup-send"]')));
    expect(m.q('[data-testid="followup-done"]')).not.toBeNull();
    await m.render(<MeetingFollowup meetingId={MEETING_B} />);
    expect(m.q('[data-testid="followup-done"]')).toBeNull();
    await act(async () => m.root.unmount());
  });

  it("starts another meeting's form from the default style, and starts the form again after a reload even when the facts key is unchanged", async () => {
    state.drafts[MEETING_A] = draftFor(MEETING_A);
    state.drafts[MEETING_B] = draftFor(MEETING_B);
    const m = mount();
    await m.render(<FollowupBody meetingId={MEETING_A} onSent={() => undefined} />);
    await m.act(() => click(m.q('[data-testid="followup-style-personal"]')));
    expect(m.q('[data-testid="followup-style-personal"]')?.getAttribute('aria-pressed')).toBe('true');
    await m.render(<FollowupBody meetingId={MEETING_B} onSent={() => undefined} />);
    expect(m.q('[data-testid="followup-style-structured"]')?.getAttribute('aria-pressed')).toBe('true');

    // The send is refused as stale; meanwhile the contact got the mail in another tab, with the same facts.
    state.queue['meetings.followup.send'] = [{ error: codeError('STALE_FOLLOWUP', 'the minutes changed') }];
    await m.act(() => click(m.q('[data-testid="followup-send"]')));
    expect(m.q('[data-testid="followup-reload"]')).not.toBeNull();
    state.drafts[MEETING_B] = draftFor(MEETING_B, {
      sendsLeft: 1,
      recipients: [{ kind: 'attendee', id: 'u1', name: 'Chị Lan', email: 'lan@example.test', alreadySent: true }],
    });
    await m.act(() => click(m.q('[data-testid="followup-reload"]')));
    await m.act(() => undefined);
    expect(m.container.textContent).not.toContain('the minutes changed');
    expect(m.q('[data-testid="followup-recipients"] [role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');
    expect(m.container.textContent).toContain(f.alreadySent);
    await act(async () => m.root.unmount());
  });
});
