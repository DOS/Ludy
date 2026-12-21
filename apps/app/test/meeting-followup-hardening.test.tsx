// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM hardening tests for MeetingFollowup / FollowupBody / FollowupForm (#11376):
// org + meeting scope isolation, synchronous send/Vy/reload locks, FOLLOWUP_RECIPIENTS_MAX bounds across all addExtra branches,
// stale callback fencing and ref-backed Undo snapshots, fail-closed noteStatus error handling (manual edit + Copy still usable),
// NFC/bidi/control/surrogate-safe starter clamping and display sanitization, useId() scoping, explicit type="button",
// 44px mobile targets, and extra-email aria-invalid + aria-describedby wiring.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FOLLOWUP_NOTE_MAX,
  FOLLOWUP_RECIPIENTS_MAX,
  type FollowupDraft,
  type FollowupNoteStatus,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000011376';
const MEETING_B = '00000000-0000-4000-8000-000000011377';

type Deferred = { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
type QueueEntry = { value: unknown } | { error: unknown } | { deferred: { promise: Promise<unknown> } };

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  org: 'org-a' as string | null,
  drafts: {} as Record<string, unknown>,
  noteStatus: { meetingId: '00000000-0000-4000-8000-000000011376', enabled: true, reason: null } as FollowupNoteStatus | { error: unknown },
  queryCalls: [] as { route: string; org: string | null; input: unknown }[],
  calls: [] as { route: string; org: string | null; input: Record<string, unknown> }[],
  queryQueue: {} as Record<string, QueueEntry[]>,
  queue: {} as Record<string, QueueEntry[]>,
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
                const orgAtCall = state.org;
                state.queryCalls.push({ route, org: orgAtCall, input: opts?.input ?? null });
                const queued = state.queryQueue[route]?.shift();
                if (queued && 'deferred' in queued) return queued.deferred.promise;
                if (queued && 'error' in queued) throw queued.error;
                if (queued && 'value' in queued) return queued.value;
                if (route === 'meetings.followup.draft') {
                  const scoped = state.drafts[`${orgAtCall ?? ''}:${meetingId}`] ?? state.drafts[meetingId];
                  if (scoped !== undefined) return structuredClone(scoped);
                }
                if (route === 'meetings.followup.noteStatus') {
                  if ('error' in state.noteStatus) throw state.noteStatus.error;
                  return { ...structuredClone(state.noteStatus), meetingId };
                }
                throw new Error(`not fetched: ${route}`);
              },
            };
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.calls.push({ route, org: state.org, input });
            const next = state.queue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            if (route === 'meetings.followup.send') return { queued: 1 };
            if (route === 'meetings.followup.wording') return { ai: 'used', words: { lead: 'Vy lead.', closing: 'Vy closing.' } };
            if (route === 'meetings.followup.note') return { ai: 'used', note: 'Vy personal note body.' };
            return { ok: true };
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    getCurrentOrg: () => state.org,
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
    DialogTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) => {
      const ctx = useContext(Ctx);
      const rawProps =
        render && typeof render === 'object' && 'props' in render
          ? ((render as { props: Record<string, unknown> }).props ?? {})
          : {};
      return h(
        'button',
        {
          type: typeof rawProps.type === 'string' ? rawProps.type : undefined,
          className: typeof rawProps.className === 'string' ? rawProps.className : undefined,
          'data-testid': 'followup-open',
          onClick: () => ctx.onOpenChange(true),
        },
        children,
      );
    },
    DialogContent: ({ children }: { children?: ReactNode }) => {
      const ctx = useContext(Ctx);
      return ctx.open
        ? h(
            'div',
            { role: 'dialog' },
            h('button', { type: 'button', 'data-testid': 'followup-close', onClick: () => ctx.onOpenChange(false) }, 'Close'),
            children,
          )
        : null;
    },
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

const {
  FollowupBody,
  FollowupForm,
  MeetingFollowup,
  buildPersonalNoteStarter,
  sanitizeFollowupDisplayInline,
  sanitizeFollowupDisplayMultiline,
} = await import('../src/components/meeting-followup.tsx');

const f = en.meetings.followup;

function draftFor(meetingId: string, over: Partial<FollowupDraft> = {}): FollowupDraft {
  return {
    meetingId,
    lang: 'vi',
    org: 'Công ty Tiên Phong',
    factsKey: 'fk-1',
    facts: { summary: 'Chốt báo giá tuần này.', decisions: ['Giữ giá cũ'], items: [{ title: 'Gửi báo giá', who: 'An', when: 'Thứ Sáu' }] },
    words: { subject: 'Tóm tắt cuộc họp', greeting: 'Xin chào,', lead: 'Cảm ơn mọi người.', closing: 'Trân trọng.' },
    recipients: [{ kind: 'attendee', id: 'u1', name: 'Chị Lan', email: 'lan@example.test', alreadySent: false }],
    sendsLeft: 3,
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

function hasMobileTarget(node: FakeDomNode | null | undefined): boolean {
  if (!node) return false;
  const cls = node.className;
  return cls.includes('max-md:min-h-11') || cls.includes('min-h-11');
}

function hasUnsafeControlOrSurrogate(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return true;
    if (ch !== '\n' && (code < 0x20 || (code >= 0x7f && code <= 0x9f))) return true;
    if (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

describe('MeetingFollowup hardening (#11376)', () => {
  const dom = createScopedDomHarness(() => {
    state.client.clear();
    state.org = 'org-a';
    state.drafts = {};
    state.noteStatus = { meetingId: MEETING_A, enabled: true, reason: null };
    state.queryCalls.length = 0;
    state.calls.length = 0;
    state.queryQueue = {};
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
    return { container, root, render, q, act: act$ };
  }

  describe('org and meeting isolation', () => {
    it('closes open dialog and clears queued status when org switches even for the same meetingId, and guards blank meetingId', async () => {
      state.drafts[`org-a:${MEETING_A}`] = draftFor(MEETING_A, { org: 'Org A' });
      state.drafts[`org-b:${MEETING_A}`] = draftFor(MEETING_A, { org: 'Org B' });
      const m = mount();

      // Blank/whitespace meetingId renders nothing and triggers zero queries.
      await m.render(<MeetingFollowup meetingId="   " />);
      expect(m.q('[data-testid="meeting-followup"]')).toBeNull();
      expect(state.queryCalls).toHaveLength(0);

      // Open dialog in org-a.
      await m.render(<MeetingFollowup meetingId={`  ${MEETING_A}  `} />);
      await m.act(() => click(m.q('[data-testid="followup-open"]')));
      expect(m.q('[role="dialog"]')).not.toBeNull();
      expect(m.q('[data-testid="followup-form"]')).not.toBeNull();

      // Switch to org-b while dialog is open: dialog closes immediately without querying org-b.
      const callsBeforeSwitch = state.queryCalls.length;
      state.org = 'org-b';
      await m.render(<MeetingFollowup meetingId={MEETING_A} />);
      expect(m.q('[role="dialog"]')).toBeNull();
      expect(state.queryCalls.length).toBe(callsBeforeSwitch);

      // Send in org-b -> shows queued line -> switching back to org-a drops queued line.
      await m.act(() => click(m.q('[data-testid="followup-open"]')));
      await m.act(() => click(m.q('[data-testid="followup-send"]')));
      expect(m.q('[data-testid="followup-done"]')).not.toBeNull();

      state.org = 'org-a';
      await m.render(<MeetingFollowup meetingId={MEETING_A} />);
      expect(m.q('[data-testid="followup-done"]')).toBeNull();
      await act(async () => m.root.unmount());
    });

    it('guards FollowupBody queries for empty meetingId and isolates org query keys and state', async () => {
      state.drafts[`org-a:${MEETING_A}`] = draftFor(MEETING_A, {
        facts: { summary: 'Org A summary', decisions: [], items: [] },
      });
      state.drafts[`org-b:${MEETING_A}`] = draftFor(MEETING_A, {
        facts: { summary: 'Org B summary', decisions: [], items: [] },
      });
      const m = mount();

      await m.render(<FollowupBody meetingId="  " onSent={() => undefined} />);
      expect(state.queryCalls).toHaveLength(0);
      expect(m.q('[data-testid="followup-form"]')).toBeNull();

      await m.render(<FollowupBody meetingId={MEETING_A} onSent={() => undefined} />);
      expect(m.container.textContent).toContain('Org A summary');
      await m.act(() => click(m.q('[data-testid="followup-style-personal"]')));
      expect(m.q('[data-testid="followup-style-personal"]')?.getAttribute('aria-pressed')).toBe('true');

      // Switch org: FollowupBody remounts, fetches org-b under its own query key, and resets style to structured.
      state.org = 'org-b';
      await m.render(<FollowupBody meetingId={MEETING_A} onSent={() => undefined} />);
      expect(m.container.textContent).toContain('Org B summary');
      expect(m.container.textContent).not.toContain('Org A summary');
      expect(m.q('[data-testid="followup-style-structured"]')?.getAttribute('aria-pressed')).toBe('true');
      await act(async () => m.root.unmount());
    });

    it('fences onSent when org switches before an in-flight send resolves, yet preserves queued confirmation if dialog closes mid-send on same scope', async () => {
      state.drafts[`org-a:${MEETING_A}`] = draftFor(MEETING_A);
      const pending = deferred();
      state.queue['meetings.followup.send'] = [{ deferred: pending }];
      const onSent = vi.fn();
      const m = mount();

      await m.render(<FollowupBody meetingId={MEETING_A} onSent={onSent} />);
      await m.act(() => click(m.q('[data-testid="followup-send"]')));
      expect(state.calls.filter((c) => c.route === 'meetings.followup.send')).toHaveLength(1);

      // Org changes before send completes (even prior to component re-render).
      state.org = 'org-b';
      await act(async () => {
        pending.resolve({ queued: 2 });
        await flush();
      });
      expect(onSent).not.toHaveBeenCalled();
      await act(async () => m.root.unmount());

      // Closing the dialog while send is in flight on the SAME org + meeting still shows queued confirmation.
      state.org = 'org-a';
      const pendingClose = deferred();
      state.queue['meetings.followup.send'] = [{ deferred: pendingClose }];
      const m2 = mount();
      await m2.render(<MeetingFollowup meetingId={MEETING_A} />);
      await m2.act(() => click(m2.q('[data-testid="followup-open"]')));
      await m2.act(() => click(m2.q('[data-testid="followup-send"]')));
      await m2.act(() => click(m2.q('[data-testid="followup-close"]')));
      expect(m2.q('[role="dialog"]')).toBeNull();
      await act(async () => {
        pendingClose.resolve({ queued: 2 });
        await flush();
      });
      expect(m2.q('[data-testid="followup-done"]')?.textContent).toContain('2');
      await act(async () => m2.root.unmount());
    });
  });

  describe('synchronous locks, reload safety, and recipient bounds', () => {
    it('prevents duplicate synchronous send calls on rapid same-tick double-click and unlocks after error', async () => {
      const first = deferred();
      state.queue['meetings.followup.send'] = [{ deferred: first }, { value: { queued: 1 } }];
      const onSent = vi.fn();
      const m = mount();

      await m.render(<FollowupForm draft={draftFor(MEETING_A)} onSent={onSent} />);
      const sendBtn = m.q('[data-testid="followup-send"]');
      // Two clicks inside one act() before React re-renders send.isPending.
      await m.act(() => {
        click(sendBtn);
        click(sendBtn);
      });
      expect(state.calls.filter((c) => c.route === 'meetings.followup.send')).toHaveLength(1);

      // Reject first send -> lock releases and retry succeeds.
      await act(async () => {
        first.reject(new Error('transient error'));
        await flush();
      });
      await m.act(() => click(m.q('[data-testid="followup-send"]')));
      expect(state.calls.filter((c) => c.route === 'meetings.followup.send')).toHaveLength(2);
      expect(onSent).toHaveBeenCalledWith(1);
      await act(async () => m.root.unmount());
    });

    it('prevents duplicate metered Vy calls on rapid same-tick double-click for both wording and personal note', async () => {
      const pendingWording = deferred();
      state.queue['meetings.followup.wording'] = [{ deferred: pendingWording }];
      const m = mount();

      await m.render(<FollowupForm draft={draftFor(MEETING_A)} onSent={() => undefined} />);
      const wordingBtn = m.q('[data-testid="followup-wording"]');
      const sendBtn = m.q('[data-testid="followup-send"]');
      await m.act(() => {
        click(wordingBtn);
        click(wordingBtn);
        // Same-tick send while Vy wording is synchronously locked is also blocked.
        click(sendBtn);
      });
      expect(state.calls.filter((c) => c.route === 'meetings.followup.wording')).toHaveLength(1);
      expect(state.calls.filter((c) => c.route === 'meetings.followup.send')).toHaveLength(0);
      await act(async () => {
        pendingWording.resolve({ ai: 'used', words: { lead: 'Vy lead.', closing: 'Vy closing.' } });
        await flush();
      });

      // Now test personal note rapid double-click (key remounts FollowupForm with initialStyle="personal_note").
      const pendingNote = deferred();
      state.queue['meetings.followup.note'] = [{ deferred: pendingNote }];
      await m.render(
        <FollowupForm
          key={MEETING_B}
          draft={draftFor(MEETING_B)}
          initialStyle="personal_note"
          noteStatus={{ meetingId: MEETING_B, enabled: true, reason: null }}
          onSent={() => undefined}
        />,
      );
      const genBtn = m.q('[data-testid="followup-note-generate"]');
      await m.act(() => {
        click(genBtn);
        click(genBtn);
      });
      expect(state.calls.filter((c) => c.route === 'meetings.followup.note')).toHaveLength(1);
      await act(async () => {
        pendingNote.resolve({ ai: 'used', note: 'Vy note.' });
        await flush();
      });
      await act(async () => m.root.unmount());
    });

    it('locks rapid reload clicks, catches rejected refetch, and fences setReloadEpoch after unmount', async () => {
      state.drafts[`org-a:${MEETING_A}`] = draftFor(MEETING_A);
      const m = mount();

      await m.render(<FollowupBody meetingId={MEETING_A} onSent={() => undefined} />);
      state.queue['meetings.followup.send'] = [{ error: codeError('STALE_FOLLOWUP', 'minutes changed') }];
      await m.act(() => click(m.q('[data-testid="followup-send"]')));
      expect(m.q('[data-testid="followup-reload"]')).not.toBeNull();

      // Queue a deferred refetch and click Reload twice synchronously: only one refetch fires.
      const refetchDef = deferred();
      const draftCallsBefore = state.queryCalls.filter((c) => c.route === 'meetings.followup.draft').length;
      state.queryQueue['meetings.followup.draft'] = [{ deferred: refetchDef }];
      const reloadBtn = m.q('[data-testid="followup-reload"]');
      await m.act(() => {
        click(reloadBtn);
        click(reloadBtn);
      });
      expect(state.queryCalls.filter((c) => c.route === 'meetings.followup.draft').length).toBe(draftCallsBefore + 1);

      // Unmount while refetch is still pending, then resolve: no crash or late state update.
      await act(async () => m.root.unmount());
      await act(async () => {
        refetchDef.resolve(draftFor(MEETING_A, { sendsLeft: 1 }));
        await flush();
      });

      // Standalone FollowupForm catches rejected onReload cleanly and unlocks.
      const m2 = mount();
      const onReload = vi.fn().mockRejectedValueOnce(new Error('refetch failed')).mockResolvedValueOnce(undefined);
      await m2.render(<FollowupForm draft={draftFor(MEETING_A)} onSent={() => undefined} onReload={onReload} />);
      state.queue['meetings.followup.send'] = [{ error: codeError('STALE_FOLLOWUP', 'stale') }];
      await m2.act(() => click(m2.q('[data-testid="followup-send"]')));
      await m2.act(() => {
        click(m2.q('[data-testid="followup-reload"]'));
        click(m2.q('[data-testid="followup-reload"]'));
      });
      expect(onReload).toHaveBeenCalledTimes(1);
      // Lock released after rejection -> second click works.
      await m2.act(() => click(m2.q('[data-testid="followup-reload"]')));
      expect(onReload).toHaveBeenCalledTimes(2);
      await act(async () => m2.root.unmount());
    });

    it('enforces FOLLOWUP_RECIPIENTS_MAX across new outsider, unticked outsider, and suggested recipient branches', async () => {
      const m = mount();
      const suggestedRecipients = [
        { kind: 'attendee' as const, id: 'u0', name: 'Unticked', email: 'unticked@example.test', alreadySent: true },
      ];
      await m.render(<FollowupForm draft={draftFor(MEETING_A, { recipients: suggestedRecipients })} onSent={() => undefined} />);

      const addAddr = async (addr: string) => {
        await m.act(() => setValue(m.q('[data-testid="followup-extra-input"]'), addr));
        await m.act(() => click(m.q('[data-testid="followup-add"]')));
      };

      // Add exactly FOLLOWUP_RECIPIENTS_MAX outsiders.
      for (let i = 0; i < FOLLOWUP_RECIPIENTS_MAX; i += 1) {
        await addAddr(`out${i}@example.test`);
      }
      expect(m.container.querySelectorAll('[data-testid="followup-outsider"]')).toHaveLength(FOLLOWUP_RECIPIENTS_MAX);
      expect(m.q('[data-testid="followup-send"]')?.textContent).toContain(`Send to ${FOLLOWUP_RECIPIENTS_MAX}`);

      // 21st new outsider is blocked (neither extra nor chosen grows).
      await addAddr('overflow@example.test');
      expect(m.container.querySelectorAll('[data-testid="followup-outsider"]')).toHaveLength(FOLLOWUP_RECIPIENTS_MAX);
      expect(m.q('[data-testid="followup-send"]')?.textContent).toContain(`Send to ${FOLLOWUP_RECIPIENTS_MAX}`);

      // Adding an unticked suggested recipient while at cap is also blocked.
      await addAddr('unticked@example.test');
      expect(m.q('[data-testid="followup-send"]')?.textContent).toContain(`Send to ${FOLLOWUP_RECIPIENTS_MAX}`);

      // Untick one outsider -> chosen drops to 19; adding a replacement outsider evicts the unticked entry while keeping extra bounded at 20.
      const firstOutsiderBox = m.container.querySelector('[data-testid="followup-outsider"]')?.querySelector('[role="checkbox"]');
      await m.act(() => click(firstOutsiderBox));
      expect(m.q('[data-testid="followup-send"]')?.textContent).toContain(`Send to ${FOLLOWUP_RECIPIENTS_MAX - 1}`);
      await addAddr('replacement@example.test');
      expect(m.container.querySelectorAll('[data-testid="followup-outsider"]')).toHaveLength(FOLLOWUP_RECIPIENTS_MAX);
      expect(m.q('[data-testid="followup-send"]')?.textContent).toContain(`Send to ${FOLLOWUP_RECIPIENTS_MAX}`);
      expect(m.container.textContent).toContain('replacement@example.test');
      expect(m.container.textContent).not.toContain('out0@example.test');

      // Untick one outsider and re-entering that same existing outsider re-ticks it cleanly up to the cap.
      const nextFirstBox = m.container.querySelector('[data-testid="followup-outsider"]')?.querySelector('[role="checkbox"]');
      await m.act(() => click(nextFirstBox));
      expect(m.q('[data-testid="followup-send"]')?.textContent).toContain(`Send to ${FOLLOWUP_RECIPIENTS_MAX - 1}`);
      await addAddr('out1@example.test');
      expect(m.container.querySelectorAll('[data-testid="followup-outsider"]')).toHaveLength(FOLLOWUP_RECIPIENTS_MAX);
      expect(m.q('[data-testid="followup-send"]')?.textContent).toContain(`Send to ${FOLLOWUP_RECIPIENTS_MAX}`);
      await act(async () => m.root.unmount());
    });
  });

  describe('stale callback fencing, ref-backed Undo snapshots, and noteStatus error fail-closed', () => {
    it('captures the latest edited lead/closing/noteBody via refs for Undo and fences stale Vy callbacks on org switch', async () => {
      const m = mount();
      await m.render(<FollowupForm draft={draftFor(MEETING_A)} onSent={() => undefined} />);

      // User edits lead and closing before clicking Vy.
      await m.act(() => setValue(m.q('[data-testid="followup-lead"]'), 'User custom lead.'));
      await m.act(() => setValue(m.q('[data-testid="followup-closing"]'), 'User custom closing.'));
      await m.act(() => click(m.q('[data-testid="followup-wording"]')));
      expect(m.q('[data-testid="followup-lead"]')?.value).toBe('Vy lead.');
      expect(m.q('[data-testid="followup-closing"]')?.value).toBe('Vy closing.');

      // Undo restores the user's latest edits, not the initial draft text.
      await m.act(() => click(m.q('[data-testid="followup-wording-undo"]')));
      expect(m.q('[data-testid="followup-lead"]')?.value).toBe('User custom lead.');
      expect(m.q('[data-testid="followup-closing"]')?.value).toBe('User custom closing.');

      // Stale Vy response after org switch must not overwrite lead/closing.
      const staleWording = deferred();
      state.queue['meetings.followup.wording'] = [{ deferred: staleWording }];
      await m.act(() => click(m.q('[data-testid="followup-wording"]')));
      state.org = 'org-b';
      await act(async () => {
        staleWording.resolve({ ai: 'used', words: { lead: 'Stale org-a lead.', closing: 'Stale org-a closing.' } });
        await flush();
      });
      expect(m.q('[data-testid="followup-lead"]')?.value).toBe('User custom lead.');
      expect(m.q('[data-testid="followup-review"]')).toBeNull();
      await act(async () => m.root.unmount());
    });

    it('captures latest noteBody via ref for personal-note Undo and fences unmounted generateNote', async () => {
      const m = mount();
      await m.render(
        <FollowupForm
          draft={draftFor(MEETING_A)}
          initialStyle="personal_note"
          noteStatus={{ meetingId: MEETING_A, enabled: true, reason: null }}
          onSent={() => undefined}
        />,
      );
      await m.act(() => setValue(m.q('[data-testid="followup-note-body"]'), 'My custom personal note.'));
      await m.act(() => click(m.q('[data-testid="followup-note-generate"]')));
      expect(m.q('[data-testid="followup-note-body"]')?.value).toBe('Vy personal note body.');

      await m.act(() => click(m.q('[data-testid="followup-note-undo"]')));
      expect(m.q('[data-testid="followup-note-body"]')?.value).toBe('My custom personal note.');

      // Unmount while generateNote is pending -> resolves cleanly without error.
      const pendingNote = deferred();
      state.queue['meetings.followup.note'] = [{ deferred: pendingNote }];
      await m.act(() => click(m.q('[data-testid="followup-note-generate"]')));
      await act(async () => m.root.unmount());
      await act(async () => {
        pendingNote.resolve({ ai: 'used', note: 'Late note.' });
        await flush();
      });
    });

    it('fails closed on noteStatus.error while keeping manual editing, Copy email, and human Send 100% usable', async () => {
      state.drafts[`org-a:${MEETING_A}`] = draftFor(MEETING_A);
      state.noteStatus = { error: new Error('note status unavailable') };
      const writeText = vi.fn(async () => undefined);
      const prevClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });

      const onSent = vi.fn();
      const m = mount();
      try {
        await m.render(<FollowupBody meetingId={MEETING_A} onSent={onSent} />);
        await m.act(() => click(m.q('[data-testid="followup-style-personal"]')));

        // noteStatus error is surfaced and Vy generate button + hint are disabled (fail-closed).
        expect(m.q('[data-testid="followup-note-status-error"]')?.textContent).toContain('note status unavailable');
        expect(m.q('[data-testid="followup-note-generate"]')?.disabled).toBe(true);
        expect(m.q('[data-testid="followup-note-hint"]')?.disabled).toBe(true);
        await m.act(() => click(m.q('[data-testid="followup-note-generate"]')));
        expect(state.calls.filter((c) => c.route === 'meetings.followup.note')).toHaveLength(0);

        // Manual editing, 1-click Copy, and explicit Send remain 100% usable.
        const bodyField = m.q('[data-testid="followup-note-body"]');
        expect(bodyField?.disabled).toBe(false);
        await m.act(() => setValue(bodyField, 'Ghi chú thủ công sau cuộc họp.'));
        expect(m.q('[data-testid="followup-copy-email"]')?.disabled).toBe(false);
        await m.act(() => click(m.q('[data-testid="followup-copy-email"]')));
        expect(writeText).toHaveBeenCalledTimes(1);
        expect((writeText.mock.calls[0] as unknown as [string])[0]).toContain('Ghi chú thủ công sau cuộc họp.');

        // Retrying noteStatus recovers Vy generation without losing the user's manual edits.
        const retryBtn = m.q('[data-testid="followup-note-status-retry"]');
        expect(retryBtn?.getAttribute('type')).toBe('button');
        expect(hasMobileTarget(retryBtn)).toBe(true);
        state.noteStatus = { meetingId: MEETING_A, enabled: true, reason: null };
        await m.act(() => click(retryBtn));
        expect(m.q('[data-testid="followup-note-status-error"]')).toBeNull();
        expect(m.q('[data-testid="followup-note-generate"]')?.disabled).toBe(false);
        expect(m.q('[data-testid="followup-note-body"]')?.value).toBe('Ghi chú thủ công sau cuộc họp.');

        expect(m.q('[data-testid="followup-send"]')?.disabled).toBe(false);
        await m.act(() => click(m.q('[data-testid="followup-send"]')));
        expect(onSent).toHaveBeenCalledWith(1);
        await act(async () => m.root.unmount());
      } finally {
        if (prevClipboard) Object.defineProperty(globalThis.navigator, 'clipboard', prevClipboard);
        else delete (globalThis.navigator as unknown as Record<string, unknown>).clipboard;
      }
    });
  });

  describe('Unicode NFC, surrogate-safe clamping, and control/bidi display sanitization', () => {
    it('normalizes NFD Vietnamese text to NFC, strips controls/bidi/lone surrogates, and clamps without splitting surrogates or graphemes', () => {
      const nfd = 'Tie\u0302\u0301ng Vie\u0323\u0302t';
      const dirtyDraft = draftFor(MEETING_A, {
        words: {
          subject: 'Subject',
          greeting: `Xin cha\u0300o\u202E\x07\uD83D,`,
          lead: `${nfd}\u2066\x85\uDE00`,
          closing: 'Tra\u0302n tro\u0323ng.',
        },
        facts: {
          summary: `${nfd}\r\nDo\u0300ng 2\u202E`,
          decisions: ['Quye\u0302\u0301t đi\u0323nh\x00\u202D'],
          items: [{ title: 'Co\u0302ng vie\u0323\u0302c\u2067\uD800', who: 'An', when: 'Mai' }],
        },
      });
      const starter = buildPersonalNoteStarter(dirtyDraft);
      expect(starter).toBe(starter.normalize('NFC'));
      expect(starter).toContain('Tiếng Việt');
      expect(starter).toContain('Xin chào,');
      expect(starter).toContain('Trân trọng.');
      expect(starter).toContain('Dòng 2');
      expect(starter).toContain('- Quyết định');
      expect(starter).toContain('- Công việc');
      expect(hasUnsafeControlOrSurrogate(starter)).toBe(false);

      // Surrogate pair and ZWJ emoji right at FOLLOWUP_NOTE_MAX boundary must never be split.
      const longBody = `${'a'.repeat(FOLLOWUP_NOTE_MAX - 10)}😀👨‍👩‍👧‍👦end`;
      const clamped = buildPersonalNoteStarter(
        draftFor(MEETING_A, {
          words: { subject: 'S', greeting: 'Hi', lead: longBody, closing: 'Bye' },
          facts: { summary: '', decisions: [], items: [] },
        }),
      );
      expect(clamped.length).toBeLessThanOrEqual(FOLLOWUP_NOTE_MAX);
      expect(Array.from(clamped).length).toBeLessThanOrEqual(FOLLOWUP_NOTE_MAX);
      // Verify zero lone surrogates after clamping.
      expect(clamped).toBe(clamped.toWellFormed());
      // Ensure the ZWJ emoji was either kept intact or omitted completely, never half-sliced.
      expect(clamped.endsWith('\u200D')).toBe(false);
      expect(sanitizeFollowupDisplayInline('A\u202E\x07\uD83DB\uDE00')).toBe('AB');
      expect(sanitizeFollowupDisplayMultiline('Line 1\u202E\r\nLine 2\x00')).toBe('Line 1\nLine 2');
    });

    it('sanitizes server strings in primary/secondary factsPanel and recipient names while preserving clean display', async () => {
      const dirtyDraft = draftFor(MEETING_A, {
        stage: 'published',
        bilingual: true,
        availableVersions: ['en'],
        facts: {
          summary: 'To\u0301m ta\u0306\u0301t\u202E\x07\uD83D',
          decisions: ['Cho\u0302\u0301t gia\u0301\u2066\uDE00'],
          items: [{ title: 'Gu\u031B\u0309i mail\x01', who: 'Lan\u202E', when: 'Thu\u031B\u0301 6\u2069' }],
        },
        secondary: {
          lang: 'en',
          facts: {
            summary: 'Summary\u202E\x00',
            decisions: ['Keep price\u2066'],
            items: [{ title: 'Send email\uD800', who: 'Lan\x7F', when: 'Fri\u202D' }],
          },
        },
        recipients: [{ kind: 'attendee', id: 'u1', name: 'Chi\u0323 Lan\u202E\x07\uD83D', email: 'lan@example.test', alreadySent: false }],
      });
      const m = mount();
      await m.render(<FollowupForm draft={dirtyDraft} bilingual onSent={() => undefined} />);

      const factsText = m.q('[data-testid="followup-facts"]')?.textContent ?? '';
      const secondaryText = m.q('[data-testid="followup-facts-secondary"]')?.textContent ?? '';
      const recipientsText = m.q('[data-testid="followup-recipients"]')?.textContent ?? '';

      expect(factsText).toContain('Tóm tắt');
      expect(factsText).toContain('Chốt giá');
      expect(factsText).toContain('Gửi mail');
      expect(secondaryText).toContain('Summary');
      expect(secondaryText).toContain('Keep price');
      expect(secondaryText).toContain('Send email');
      expect(recipientsText).toContain('Chị Lan');
      for (const txt of [factsText, secondaryText, recipientsText]) {
        expect(hasUnsafeControlOrSurrogate(txt)).toBe(false);
      }
      await act(async () => m.root.unmount());
    });
  });

  describe('accessibility, unique useId scoping, explicit button types, and 44px mobile targets', () => {
    it('scopes default field IDs uniquely via useId() when idPrefix is empty and preserves explicit idPrefix', async () => {
      const m = mount();
      await m.render(
        <div>
          <FollowupForm draft={draftFor(MEETING_A)} onSent={() => undefined} />
          <FollowupForm draft={draftFor(MEETING_B)} onSent={() => undefined} />
          <FollowupForm draft={draftFor(MEETING_A)} idPrefix="qs-" onSent={() => undefined} />
        </div>,
      );

      const subjects = m.container.querySelectorAll('[data-testid="followup-subject"]');
      expect(subjects).toHaveLength(3);
      const id0 = subjects[0]!.getAttribute('id') ?? '';
      const id1 = subjects[1]!.getAttribute('id') ?? '';
      const id2 = subjects[2]!.getAttribute('id') ?? '';
      expect(id0).not.toBe('');
      expect(id0).not.toBe('followup-subject');
      expect(id1).not.toBe('');
      expect(id1).not.toBe(id0);
      expect(id2).toBe('qs-followup-subject');

      // Every label htmlFor points to a matching input/textarea ID.
      const labels = m.container.querySelectorAll('label');
      const linkedLabels = labels.filter((l) => Boolean(l.getAttribute('for')));
      expect(linkedLabels.length).toBeGreaterThanOrEqual(12);
      for (const lbl of linkedLabels) {
        const targetId = lbl.getAttribute('for')!;
        expect(m.container.querySelector(`[id="${targetId}"]`)).not.toBeNull();
      }
      await act(async () => m.root.unmount());
    });

    it('sets explicit type="button", 44px mobile targets, zero native title attrs, and aria-invalid + aria-describedby on extra email', async () => {
      state.drafts[`org-a:${MEETING_A}`] = draftFor(MEETING_A, { hasPublished: true, hasDraft: true, stage: 'published' });
      const m = mount();
      await m.render(<MeetingFollowup meetingId={MEETING_A} />);

      const trigger = m.q('[data-testid="followup-open"]');
      expect(trigger?.getAttribute('type')).toBe('button');
      expect(hasMobileTarget(trigger)).toBe(true);

      await m.act(() => click(trigger));
      // Trigger STALE_FOLLOWUP + wording so Undo and Reload buttons are also mounted.
      await m.act(() => click(m.q('[data-testid="followup-wording"]')));
      await m.act(() => click(m.q('[data-testid="followup-review"] [role="checkbox"]')));
      state.queue['meetings.followup.send'] = [{ error: codeError('STALE_FOLLOWUP', 'stale') }];
      await m.act(() => click(m.q('[data-testid="followup-send"]')));

      const buttonTestIds = [
        'followup-stage-published',
        'followup-stage-draft',
        'followup-style-structured',
        'followup-style-personal',
        'followup-wording',
        'followup-wording-undo',
        'followup-add',
        'followup-reload',
        'followup-send',
        'followup-copy-email',
      ];
      for (const tid of buttonTestIds) {
        const btn = m.q(`[data-testid="${tid}"]`);
        expect(btn, `missing ${tid}`).not.toBeNull();
        expect(btn?.getAttribute('type'), `${tid} type`).toBe('button');
        expect(hasMobileTarget(btn), `${tid} 44px target`).toBe(true);
        expect(btn?.getAttribute('title'), `${tid} native title`).toBeNull();
      }

      // Extra email input: invalid address sets aria-invalid="true" and aria-describedby -> ErrorText id.
      const extraInput = m.q('[data-testid="followup-extra-input"]');
      expect(hasMobileTarget(extraInput)).toBe(true);
      expect(extraInput?.getAttribute('aria-invalid')).toBeNull();
      expect(extraInput?.getAttribute('aria-describedby')).toBeNull();

      await m.act(() => setValue(extraInput, 'not-an-email'));
      await m.act(() => click(m.q('[data-testid="followup-add"]')));
      expect(extraInput?.getAttribute('aria-invalid')).toBe('true');
      const errId = extraInput?.getAttribute('aria-describedby');
      expect(errId).toBeTruthy();
      const errNode = m.container.querySelector(`[id="${errId!}"]`);
      expect(errNode?.textContent).toContain(f.addressInvalid);

      // Editing clears aria-invalid and aria-describedby.
      await m.act(() => setValue(extraInput, 'valid@example.test'));
      expect(extraInput?.getAttribute('aria-invalid')).toBeNull();
      expect(extraInput?.getAttribute('aria-describedby')).toBeNull();

      // Switch to personal note and verify note Vy buttons also carry type="button" and 44px targets.
      await m.act(() => click(m.q('[data-testid="followup-style-personal"]')));
      await m.act(() => click(m.q('[data-testid="followup-note-generate"]')));
      for (const tid of ['followup-note-generate', 'followup-note-undo']) {
        const btn = m.q(`[data-testid="${tid}"]`);
        expect(btn, `missing ${tid}`).not.toBeNull();
        expect(btn?.getAttribute('type'), `${tid} type`).toBe('button');
        expect(hasMobileTarget(btn), `${tid} 44px target`).toBe(true);
      }
      await act(async () => m.root.unmount());
    });
  });
});
