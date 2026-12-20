// SPDX-License-Identifier: AGPL-3.0-only
// Approved minutes posted to Slack or Teams (Meetings B4, #3168): an owner or admin sees the channels card (nobody else does), the address is asked for and never shown, and the recorder's dialog shows the
// exact message, says everyone in the channel will read it, and sends only on the click: the button waits for a channel, a repeat waits for the tick. Includes SSR and mounted DOM hardening tests (#10731).
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildChatMessage, type ChatPreview, type ChatPreviewChannel } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void };
type QueueEntry = { value: unknown } | { error: unknown } | { deferred: { promise: Promise<unknown> } };

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const state = vi.hoisted(() => ({
  calls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  callQueue: {} as Record<string, QueueEntry[]>,
  queryQueue: {} as Record<string, QueueEntry[]>,
  toasts: [] as Array<{ message: string; tone?: string }>,
  invalidations: 0,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const origInvalidate = client.current.invalidateQueries.bind(client.current);
  client.current.invalidateQueries = ((...args: Parameters<typeof origInvalidate>) => {
    state.invalidations += 1;
    return origInvalidate(...args);
  }) as typeof client.current.invalidateQueries;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: async () => {
              const route = path.join('.');
              const next = state.queryQueue[route]?.shift();
              if (next && 'deferred' in next) return next.deferred.promise;
              if (next && 'error' in next) throw next.error;
              if (next && 'value' in next) return next.value;
              const cached = client.current.getQueryData(path);
              if (cached !== undefined) return cached;
              throw new Error(`not fetched: ${route}`);
            },
          });
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.calls.push({ route, input });
            const next = state.callQueue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            if (route === 'meetings.chat.saveChannel') {
              return { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0099', kind: input.kind, label: input.label, host: 'hooks.slack.com' };
            }
            if (route === 'meetings.chat.removeChannel') {
              return { id: input.id };
            }
            if (route === 'meetings.chat.post') {
              return { postId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0088', state: 'queued' };
            }
            throw new Error(`unexpected rpc call: ${route}`);
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push(tone === undefined ? { message } : { message, tone });
    return state.toasts.length;
  },
}));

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
  const { cloneElement, createContext, createElement: h, isValidElement, useContext, useState } = await import('react');
  const Ctx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    Dialog: ({ open, onOpenChange, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) => {
      const [localOpen, setLocalOpen] = useState(false);
      const isOpen = open ?? localOpen;
      const setOpen = (next: boolean) => {
        setLocalOpen(next);
        onOpenChange?.(next);
      };
      return h(Ctx.Provider, { value: { open: isOpen, setOpen } }, children);
    },
    DialogTrigger: ({ render, disabled, children }: { render?: ReactElement; disabled?: boolean; children?: ReactNode }) => {
      const ctx = useContext(Ctx);
      const onClick = () => {
        if (!disabled) ctx.setOpen(true);
      };
      if (isValidElement<{ onClick?: () => void; disabled?: boolean; children?: ReactNode }>(render)) {
        return cloneElement(render, { onClick, disabled: Boolean(disabled || render.props.disabled) }, children);
      }
      return h('button', { type: 'button', disabled: Boolean(disabled), onClick }, children);
    },
    DialogContent: ({ children }: { children?: ReactNode }) => (useContext(Ctx).open ? h('div', { role: 'dialog' }, children) : null),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('footer', null, children),
    DialogClose: ({ render, onClick, children }: { render?: ReactElement; onClick?: () => void; children?: ReactNode }) => {
      const ctx = useContext(Ctx);
      const handle = () => {
        onClick?.();
        ctx.setOpen(false);
      };
      if (isValidElement<{ onClick?: () => void; children?: ReactNode }>(render)) {
        return cloneElement(render, { onClick: handle }, children);
      }
      return h('button', { type: 'button', onClick: handle }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ChatForm, MeetingChatPost, MinutesChannelsCard, PostOutcome } = await import('../src/components/meeting-chat.tsx');

const MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const channel = (over: Partial<ChatPreviewChannel> = {}): ChatPreviewChannel => ({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001', kind: 'slack', label: 'Kênh #hop-giao-ban', host: 'hooks.slack.com', last: 'none', lastAt: null, needsTick: false, ...over });
const preview = (over: Partial<ChatPreview> = {}): ChatPreview => ({
  meetingId: MEETING,
  factsKey: 'a'.repeat(64),
  message: buildChatMessage({
    lang: 'vi',
    title: 'Họp giao ban tuần',
    day: '2026-11-13',
    facts: { summary: 'Chốt báo giá tuần này.', decisions: ['Giữ giá cũ'], items: [{ title: 'Gửi báo giá cho khách', who: 'An', when: 'thứ sáu' }] },
  }),
  tooLong: false,
  link: `https://app.test/acme/meetings/${MEETING}`,
  channels: [channel()],
  postsLeft: 6,
  ...over,
});
const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'en') => (
  <QueryClientProvider client={client.current}>
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);
const form = (p: ChatPreview, locale: 'en' | 'vi' = 'en') => renderToStaticMarkup(wrap(<ChatForm preview={p} onDone={() => {}} />, locale));
const sendDisabled = (html: string) => /<button[^>]*\sdisabled=""[^>]*data-testid="chat-send"/.test(html) || /<button[^>]*data-testid="chat-send"[^>]*\sdisabled=""/.test(html);

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeInput(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected an input node');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function pickSelect(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected a select node');
  for (const option of node.options) option.selected = option.value === value;
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function pickRadio(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a radio node');
  node.checked = true;
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a form node');
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

describe('ChatForm', () => {
  it('shows the exact message, the link back, the warning that everyone in the channel will read it, and the posts left', () => {
    const html = form(preview());
    expect(html).toContain('Họp giao ban tuần');
    expect(html).toContain('13/11/2026');
    expect(html).toContain('Chốt báo giá tuần này.');
    expect(html).toContain('• Giữ giá cũ');
    expect(html).toContain('• Gửi báo giá cho khách (An, thứ sáu)');
    expect(html).toContain(`https://app.test/acme/meetings/${MEETING}`);
    expect(html).toContain(en.meetings.chat.warning);
    expect(html).toContain(en.meetings.chat.linkNote);
    expect(html).toContain('6 posts left');
    expect(html).toContain('Kênh #hop-giao-ban');
    expect(html).toContain('hooks.slack.com');
  });

  it('says the same in Vietnamese', () => {
    const html = form(preview(), 'vi');
    expect(html).toContain(viMessages.meetings.chat.warning);
    expect(html).toContain('Tóm tắt');
    expect(html).toContain(viMessages.meetings.chat.messageTitle);
  });

  it('sends nothing until a channel is picked: with two channels none is chosen and the button waits', () => {
    const two = preview({ channels: [channel(), channel({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0002', kind: 'teams', label: 'Nhóm Kinh doanh', host: 'prod-12.southeastasia.logic.azure.com' })] });
    const html = form(two);
    expect(sendDisabled(html)).toBe(true);
    expect(html).toContain('Microsoft Teams');
    expect(sendDisabled(form(preview()))).toBe(false);
  });

  it('says there are no channels, and waits', () => {
    const html = form(preview({ channels: [] }));
    expect(html).toContain(en.meetings.chat.noChannels);
    expect(sendDisabled(html)).toBe(true);
  });

  it('waits for the tick before posting again to a channel that got the minutes, or may have, and not after a failure', () => {
    const sent = form(preview({ channels: [channel({ last: 'sent', lastAt: '2026-11-13T03:00:00.000Z', needsTick: true })] }));
    expect(sent).toContain(en.meetings.chat.last.sent);
    expect(sent).toContain('data-testid="chat-repeat"');
    expect(sendDisabled(sent)).toBe(true);
    const ambiguous = form(preview({ channels: [channel({ last: 'ambiguous', needsTick: true })] }));
    expect(ambiguous).toContain(en.meetings.chat.last.ambiguous);
    expect(ambiguous).toContain('data-testid="chat-repeat"');
    const failed = form(preview({ channels: [channel({ last: 'failed' })] }));
    expect(failed).toContain(en.meetings.chat.last.failed);
    expect(failed).not.toContain('data-testid="chat-repeat"');
    expect(sendDisabled(failed)).toBe(false);
    // An older post that went still needs the tick when the newest one failed (the server counts every earlier post).
    const afterFailed = form(preview({ channels: [channel({ last: 'failed', needsTick: true })] }));
    expect(afterFailed).toContain('data-testid="chat-repeat"');
    expect(sendDisabled(afterFailed)).toBe(true);
    expect(sendDisabled(form(preview({ channels: [channel({ last: 'busy' })] })))).toBe(true);
  });

  it('refuses a message too long to post, and a meeting that used all its posts', () => {
    const long = form(preview({ tooLong: true }));
    expect(long).toContain(en.meetings.chat.tooLong);
    expect(sendDisabled(long)).toBe(true);
    const spent = form(preview({ postsLeft: 0 }));
    expect(spent).toContain(en.meetings.chat.limitReached);
    expect(sendDisabled(spent)).toBe(true);
  });

  it('fails closed on NaN, Infinity, -Infinity, and negative postsLeft without rendering raw numbers', () => {
    for (const badPostsLeft of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -42]) {
      const html = form(preview({ postsLeft: badPostsLeft }));
      expect(html).toContain(en.meetings.chat.limitReached);
      expect(sendDisabled(html)).toBe(true);
      expect(html).not.toContain('NaN');
      expect(html).not.toContain('Infinity');
      expect(html).not.toContain('-1 posts');
    }
  });

  it('renders channel list as a labelled radiogroup and sets explicit type="button" on chat-send', () => {
    const html = form(preview());
    expect(html).toMatch(/<div[^>]*role="radiogroup"[^>]*aria-labelledby="([^"]+)"[^>]*data-testid="chat-channels"/);
    const match = /aria-labelledby="([^"]+)"[^>]*data-testid="chat-channels"/.exec(html);
    expect(match?.[1]).toBeTruthy();
    expect(html).toContain(`<h3 id="${match![1]}"`);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*data-testid="chat-send"/);
  });
});

describe('MeetingChatPost', () => {
  it('is one button; nothing is read or sent until it is pressed', () => {
    client.current.clear();
    const html = renderToStaticMarkup(wrap(<MeetingChatPost meetingId={MEETING} />));
    expect(html).toContain(en.meetings.chat.open);
    expect(html).not.toContain('data-testid="chat-form"');
  });
});

describe('PostOutcome', () => {
  const picked = { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001', label: 'Kênh #hop-giao-ban', kind: 'slack' as const };
  const html = (data: unknown) => {
    client.current.clear();
    client.current.setQueryData(['meetings', 'chat', 'status'], data);
    return renderToStaticMarkup(wrap(<PostOutcome meetingId={MEETING} channel={picked} />));
  };

  it('says a queued post is waiting, then how it ended, with the code in words', () => {
    expect(html({ state: 'queued', code: null, httpStatus: null, at: 'x' })).toContain('Queued to post to &quot;Kênh #hop-giao-ban&quot;');
    expect(html({ state: 'sent', code: null, httpStatus: 200, at: 'x' })).toContain('Posted to &quot;Kênh #hop-giao-ban&quot;');
    const teams = renderToStaticMarkup(wrap(<PostOutcome meetingId={MEETING} channel={{ ...picked, kind: 'teams' }} />));
    expect(teams).toContain('Teams accepted the post to');
    const failed = html({ state: 'failed', code: 'CHANNEL_GONE', httpStatus: 404, at: 'x' });
    expect(failed).toContain('nothing reached the channel');
    expect(failed).toContain(en.meetings.chat.result.code.CHANNEL_GONE);
    const ambiguous = html({ state: 'ambiguous', code: 'CHANNEL_TIMEOUT', httpStatus: null, at: 'x' });
    expect(ambiguous).toContain('Not sure whether the minutes reached');
    expect(ambiguous).toContain(en.meetings.chat.result.code.CHANNEL_TIMEOUT);
    expect(html({ state: 'dropped', code: 'CHANNEL_NOT_STANDING', httpStatus: null, at: 'x' })).toContain(en.meetings.chat.result.code.CHANNEL_NOT_STANDING);
    // A code this screen does not know is shown by itself, never the service's words.
    expect(html({ state: 'failed', code: 'SOMETHING_NEW', httpStatus: null, at: 'x' })).toContain('SOMETHING_NEW');
    expect(html({ state: 'none', code: null, httpStatus: null, at: null })).toBe('');
  });

  it('ignores unknown and prototype-key states without throwing or looking up Object.prototype', () => {
    for (const badState of ['toString', 'constructor', '__proto__', 'valueOf', 'UNKNOWN_STATE']) {
      expect(html({ state: badState, code: 'SOMETHING_NEW', httpStatus: null, at: 'x' })).toBe('');
    }
  });

  it('strips control, bidi, zero-width, and lone-surrogate characters from unknown fallback codes', () => {
    const dirty = html({ state: 'failed', code: 'ERR_\u202E\u2066\u200B\uFEFF\u0007\n\u001B\uD800CODE\uDC00', httpStatus: null, at: 'x' });
    expect(dirty).toContain('ERR_CODE');
    for (const bad of ['\u202E', '\u2066', '\u200B', '\uFEFF', '\u0007', '\u001B', '\uD800', '\uDC00']) {
      expect(dirty).not.toContain(bad);
    }

    const onlyUnsafe = html({ state: 'failed', code: '\u202E\u200B\uFEFF\u0007\uD800\uDC00', httpStatus: null, at: 'x' });
    expect(onlyUnsafe).toContain('nothing reached the channel');
    expect(onlyUnsafe).not.toContain('<p class="text-xs text-muted-foreground"></p>');
  });
});

describe('MinutesChannelsCard', () => {
  const channels = { channels: [{ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001', kind: 'slack', label: 'Kênh #hop-giao-ban', host: 'hooks.slack.com', createdAt: '2026-11-13T03:00:00.000Z' }] };

  it('is for an owner or admin only', () => {
    client.current.clear();
    client.current.setQueryData(['org', 'get'], { role: 'member' });
    client.current.setQueryData(['meetings', 'chat', 'channels'], channels);
    expect(renderToStaticMarkup(wrap(<MinutesChannelsCard />))).toBe('');
    client.current.setQueryData(['org', 'get'], { role: 'viewer' });
    expect(renderToStaticMarkup(wrap(<MinutesChannelsCard />))).toBe('');
  });

  it('lists the name, kind and host, asks for the address, says it is shown once, and never shows a saved address', () => {
    for (const role of ['owner', 'admin']) {
      client.current.clear();
      client.current.setQueryData(['org', 'get'], { role });
      client.current.setQueryData(['meetings', 'chat', 'channels'], channels);
      const html = renderToStaticMarkup(wrap(<MinutesChannelsCard />));
      expect(html).toContain(en.meetings.chat.cardTitle);
      expect(html).toContain('Kênh #hop-giao-ban');
      expect(html).toContain('hooks.slack.com');
      expect(html).toContain(en.meetings.chat.urlOnce);
      expect(html).toContain(en.meetings.chat.urlHintSlack);
      expect(html).not.toMatch(/\/services\/T|workflows\/[0-9a-f]|abcdefghijklmnopqrstuvwx|SECRETSIG/);
    }
  });

  it('uses unique useId()-derived IDs when mounted twice and wires URL aria-describedby and aria-invalid', () => {
    client.current.clear();
    client.current.setQueryData(['org', 'get'], { orgId: 'org-1', slug: 'org-1', role: 'owner' });
    client.current.setQueryData(['meetings', 'chat', 'channels'], channels);
    const html = renderToStaticMarkup(
      wrap(
        <>
          <MinutesChannelsCard />
          <MinutesChannelsCard />
        </>,
      ),
    );
    expect(html).not.toContain('id="chat-kind"');
    expect(html).not.toContain('id="chat-label"');
    expect(html).not.toContain('id="chat-url"');

    const selectIds = [...html.matchAll(/<select[^>]*\sid="([^"]+)"/g)].map((m) => m[1]!);
    const inputIds = [...html.matchAll(/<input[^>]*\sid="([^"]+)"/g)].map((m) => m[1]!);
    expect(selectIds).toHaveLength(2);
    expect(inputIds).toHaveLength(4);
    expect(new Set([...selectIds, ...inputIds]).size).toBe(6);

    const describedByMatches = [...html.matchAll(/aria-describedby="([^"]+)"/g)];
    expect(describedByMatches).toHaveLength(2);
    for (const match of describedByMatches) {
      const refIds = match[1]!.split(/\s+/).filter(Boolean);
      expect(refIds).toHaveLength(2);
      for (const refId of refIds) {
        expect(html).toContain(`<p id="${refId}"`);
      }
    }
    expect(html).toContain('aria-invalid="false"');
    expect(html).toContain('max-md:min-h-11');
  });
});

describe('Meeting chat mounted hardening (#10731)', () => {
  const dom = createScopedDomHarness(() => {
    client.current.clear();
    state.calls.length = 0;
    state.callQueue = {};
    state.queryQueue = {};
    state.toasts.length = 0;
    state.invalidations = 0;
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
        root.render(<StrictMode>{wrap(node)}</StrictMode>);
        await flush();
      });
    };
    const act$ = async (fn: () => void) => {
      await act(async () => {
        fn();
        await flush();
      });
    };
    return {
      container,
      root,
      render,
      act: act$,
      q: (sel: string) => container.querySelector(sel),
      qAll: (sel: string) => container.querySelectorAll(sel),
    };
  }

  it('wipes pasted webhook URL, label, kind, and stale mutations on org switch and unmount in MinutesChannelsCard', async () => {
    const existing = { channels: [{ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001', kind: 'slack', label: 'Kênh #hop-giao-ban', host: 'hooks.slack.com', createdAt: '2026-11-13T03:00:00.000Z' }] };
    client.current.setQueryData(['org', 'get'], { orgId: 'org-1', slug: 'org-1', role: 'owner' });
    client.current.setQueryData(['meetings', 'chat', 'channels'], existing);

    const m = mount();
    await m.render(<MinutesChannelsCard />);

    const select = m.q('select')!;
    const inputs = m.qAll('input');
    const labelInput = inputs[0]!;
    const urlInput = inputs[1]!;

    await m.act(() => {
      pickSelect(select, 'teams');
      typeInput(labelInput, 'Kênh nội bộ Org 1');
      typeInput(urlInput, 'https://hooks.slack.com/services/T1/B1/TOPSECRET999');
    });
    expect(select.value).toBe('teams');
    expect(labelInput.value).toBe('Kênh nội bộ Org 1');
    expect(urlInput.value).toBe('https://hooks.slack.com/services/T1/B1/TOPSECRET999');

    // Switch org: secret URL, label, and kind must clear immediately.
    await m.act(() => {
      client.current.setQueryData(['org', 'get'], { orgId: 'org-2', slug: 'org-2', role: 'owner' });
    });
    expect(m.q('select')!.options.find((o) => o.selected)?.value).toBe('slack');
    expect(m.container.textContent).toContain(en.meetings.chat.urlHintSlack);
    expect(m.qAll('input')[0]!.value).toBe('');
    expect(m.qAll('input')[1]!.value).toBe('');
    expect(m.container.textContent).not.toContain('TOPSECRET999');

    // Start an in-flight save in Org 2, then switch to Org 3 before it resolves -> must not toast, invalidate, or wipe Org 3 inputs.
    const saveDef = deferred();
    state.callQueue['meetings.chat.saveChannel'] = [{ deferred: saveDef }];
    await m.act(() => {
      typeInput(m.qAll('input')[0], 'Org 2 channel');
      typeInput(m.qAll('input')[1], 'https://hooks.slack.com/services/T2/B2/SECRET222');
    });
    await m.act(() => {
      submitForm(m.q('form'));
    });
    expect(state.calls.filter((c) => c.route === 'meetings.chat.saveChannel')).toHaveLength(1);

    await m.act(() => {
      client.current.setQueryData(['org', 'get'], { orgId: 'org-3', slug: 'org-3', role: 'owner' });
    });
    await m.act(() => {
      typeInput(m.qAll('input')[0], 'Org 3 fresh label');
      typeInput(m.qAll('input')[1], 'https://hooks.slack.com/services/T3/B3/SECRET333');
    });

    const invalidationsBefore = state.invalidations;
    await m.act(() => {
      saveDef.resolve({ id: 'ch-org2', kind: 'slack', label: 'Org 2 channel', host: 'hooks.slack.com' });
    });
    expect(state.toasts).toHaveLength(0);
    expect(state.invalidations).toBe(invalidationsBefore);
    expect(m.qAll('input')[0]!.value).toBe('Org 3 fresh label');
    expect(m.qAll('input')[1]!.value).toBe('https://hooks.slack.com/services/T3/B3/SECRET333');

    // Start an in-flight remove in Org 3, unmount before it resolves -> must not toast or invalidate.
    const removeDef = deferred();
    state.callQueue['meetings.chat.removeChannel'] = [{ deferred: removeDef }];
    const removeTrigger = m.qAll('button').find((b) => b.textContent.trim() === en.meetings.chat.remove);
    await m.act(() => clickNode(removeTrigger));
    const dialogButtons = m.q('[role="dialog"]')!.querySelectorAll('button');
    await m.act(() => clickNode(dialogButtons[dialogButtons.length - 1]));
    expect(state.calls.filter((c) => c.route === 'meetings.chat.removeChannel')).toHaveLength(1);

    await act(async () => {
      m.root.unmount();
      await flush();
    });
    await m.act(() => {
      removeDef.resolve({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001' });
    });
    expect(state.toasts).toHaveLength(0);
    expect(state.invalidations).toBe(invalidationsBefore);
  });

  it('displays list.error, guards invalid kind/blank submits, locks rapid save/remove double-submits, and sets aria-invalid on save error', async () => {
    client.current.setQueryData(['org', 'get'], { orgId: 'org-1', slug: 'org-1', role: 'owner' });
    state.queryQueue['meetings.chat.channels'] = [{ error: new Error('Channels fetch failed') }];

    const m = mount();
    await m.render(<MinutesChannelsCard />);
    expect(m.q('[role="alert"]')?.textContent).toContain('Channels fetch failed');

    // Load a channel and check invalid kind + blank submit guards.
    const channels = { channels: [{ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001', kind: 'slack', label: 'Kênh #hop-giao-ban', host: 'hooks.slack.com', createdAt: '2026-11-13T03:00:00.000Z' }] };
    await m.act(() => {
      client.current.setQueryData(['meetings', 'chat', 'channels'], channels);
    });

    const select = m.q('select')!;
    await m.act(() => pickSelect(select, 'teams'));
    expect(m.container.textContent).toContain(en.meetings.chat.urlHintTeams);

    // Invalid kind value must be ignored (stays on 'teams').
    await m.act(() => {
      fakeValueSetter.call(select, 'discord');
      select.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(m.container.textContent).toContain(en.meetings.chat.urlHintTeams);

    // Whitespace-only submit must not fire saveChannel.
    await m.act(() => {
      typeInput(m.qAll('input')[0], '   ');
      typeInput(m.qAll('input')[1], '   ');
    });
    await m.act(() => {
      submitForm(m.q('form'));
    });
    expect(state.calls.filter((c) => c.route === 'meetings.chat.saveChannel')).toHaveLength(0);

    // Synchronous double-submit of save within one tick fires saveChannel at most once and disables submit while pending.
    const saveDef = deferred();
    state.callQueue['meetings.chat.saveChannel'] = [{ deferred: saveDef }];
    await m.act(() => {
      typeInput(m.qAll('input')[0], '  Nhóm Sản phẩm  ');
      typeInput(m.qAll('input')[1], '  https://prod.logic.azure.com/workflows/abc  ');
    });
    await m.act(() => {
      const formEl = m.q('form');
      submitForm(formEl);
      submitForm(formEl);
    });
    const saveCalls = state.calls.filter((c) => c.route === 'meetings.chat.saveChannel');
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]?.input).toEqual({
      kind: 'teams',
      label: 'Nhóm Sản phẩm',
      url: 'https://prod.logic.azure.com/workflows/abc',
    });
    const submitBtn = m.q('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(true);

    // On save error, aria-invalid is true, error alert is linked by aria-describedby, and lock releases for retry.
    await m.act(() => {
      saveDef.reject(new Error('Webhook rejected'));
    });
    const urlInput = m.qAll('input')[1]!;
    expect(urlInput.getAttribute('aria-invalid')).toBe('true');
    const describedBy = (urlInput.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
    expect(describedBy.length).toBe(3);
    expect(m.q(`[id="${describedBy[2]}"]`)?.textContent).toContain('Webhook rejected');

    // Synchronous double-confirm of remove within one tick fires removeChannel at most once.
    const removeDef = deferred();
    state.callQueue['meetings.chat.removeChannel'] = [{ deferred: removeDef }];
    const removeTrigger = m.qAll('button').find((b) => b.textContent.trim() === en.meetings.chat.remove);
    await m.act(() => clickNode(removeTrigger));
    const dialogButtons = m.q('[role="dialog"]')!.querySelectorAll('button');
    const confirmBtn = dialogButtons[dialogButtons.length - 1]!;
    await m.act(() => {
      clickNode(confirmBtn);
      clickNode(confirmBtn);
    });
    expect(state.calls.filter((c) => c.route === 'meetings.chat.removeChannel')).toHaveLength(1);
    await m.act(() => {
      removeDef.resolve({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001' });
    });
    expect(state.toasts).toHaveLength(1);
  });

  it('surfaces query errors in PostOutcome with ErrorText instead of returning empty', async () => {
    state.queryQueue['meetings.chat.status'] = [{ error: new Error('Status poll unavailable') }];
    const picked = { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001', label: 'Kênh #hop-giao-ban', kind: 'slack' as const };

    const m = mount();
    await m.render(<PostOutcome meetingId={MEETING} channel={picked} />);
    const outcome = m.q('[data-testid="chat-outcome"]');
    expect(outcome).not.toBeNull();
    expect(outcome?.querySelector('[role="alert"]')?.textContent).toContain('Status poll unavailable');
  });

  it('locks rapid ChatForm double-submits, disables repeat checkbox mid-flight, sets type="button" on reload, and resets on factsKey change', async () => {
    const ch1 = channel({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0001', label: 'Kênh 1', needsTick: true });
    const ch2 = channel({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f0002', kind: 'teams', label: 'Kênh 2', host: 'prod.logic.azure.com', needsTick: false });
    const onDone = vi.fn();
    const onReload = vi.fn();

    const m = mount();
    await m.render(<ChatForm preview={preview({ factsKey: 'a'.repeat(64), channels: [ch1, ch2] })} onDone={onDone} onReload={onReload} />);

    // Pick channel 1 (needs repeat tick), tick repeat, then rapidly double-click Send + Ctrl+Enter in one tick.
    await m.act(() => pickRadio(m.qAll('input[type="radio"]')[0]));
    const checkbox = m.q('[role="checkbox"]')!;
    await m.act(() => clickNode(checkbox));
    expect(checkbox.getAttribute('aria-checked')).toBe('true');

    const postDef1 = deferred();
    state.callQueue['meetings.chat.post'] = [{ deferred: postDef1 }];
    await m.act(() => {
      const sendBtn = m.q('[data-testid="chat-send"]');
      clickNode(sendBtn);
      clickNode(sendBtn);
      m.q('[data-testid="chat-form"]')!.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(state.calls.filter((c) => c.route === 'meetings.chat.post')).toHaveLength(1);
    expect(m.q('[data-testid="chat-send"]')!.disabled).toBe(true);
    expect(m.q('[role="checkbox"]')!.disabled).toBe(true);
    expect(m.qAll('input[type="radio"]')[0]!.disabled).toBe(true);

    // Reject with STALE_CHAT -> shows ErrorText and reload button with explicit type="button".
    await m.act(() => {
      postDef1.reject(Object.assign(new Error('Minutes changed'), { code: 'STALE_CHAT' }));
    });
    const reloadBtn = m.q('[data-testid="chat-reload"]')!;
    expect(reloadBtn).not.toBeNull();
    expect(reloadBtn.getAttribute('type')).toBe('button');
    await m.act(() => clickNode(reloadBtn));
    expect(onReload).toHaveBeenCalledTimes(1);

    // Changing preview.factsKey (same meetingId) resets selection, repeat, error, and reload button.
    await m.act(() => {
      m.root.render(<StrictMode>{wrap(<ChatForm preview={preview({ factsKey: 'b'.repeat(64), channels: [ch1, ch2] })} onDone={onDone} onReload={onReload} />)}</StrictMode>);
    });
    expect(m.q('[data-testid="chat-reload"]')).toBeNull();
    expect(m.q('[data-testid="chat-send"]')!.disabled).toBe(true);
    expect(m.qAll('input[type="radio"]').every((r) => !r.checked)).toBe(true);

    // Start an in-flight post on factsKey 'b', then switch to factsKey 'c' before it resolves -> must not call onDone.
    const postDef2 = deferred();
    state.callQueue['meetings.chat.post'] = [{ deferred: postDef2 }];
    await m.act(() => pickRadio(m.qAll('input[type="radio"]')[1]));
    await m.act(() => clickNode(m.q('[data-testid="chat-send"]')));
    expect(state.calls.filter((c) => c.route === 'meetings.chat.post')).toHaveLength(2);

    await m.act(() => {
      m.root.render(<StrictMode>{wrap(<ChatForm preview={preview({ factsKey: 'c'.repeat(64), channels: [ch1, ch2] })} onDone={onDone} onReload={onReload} />)}</StrictMode>);
    });
    await m.act(() => {
      postDef2.resolve({ postId: 'p-stale', state: 'queued' });
    });
    expect(onDone).not.toHaveBeenCalled();
  });
});
