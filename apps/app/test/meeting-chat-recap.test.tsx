// SPDX-License-Identifier: AGPL-3.0-only
// Server-rendered and mounted DOM component tests for the chat recap of published minutes (#8896, #10486):
//   - the button shows only when there is something to recap; the dialog body shows the code-built list with AI off, the checked AI wording, the fallback note and the cut hint
//   - Copy puts the lines, one to a line, on the clipboard, refuses empty/whitespace-only input, serializes concurrent copy attempts, handles rejections cleanly, and cancels timers on dialog close
//   - Hardening (#10486): synchronous Vy double-submit lock, monotonic request epoch fencing across length toggles and meeting switches, scoped status invalidation on settle,
//     unique useId() editor association, Ctrl/Cmd+Enter busy guard, separate role="alert" vs role="status" live regions, and repeated Select all re-announcement.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecapAnswer, ChatRecapStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import type { CopyEnv } from '../src/lib/minutes-link.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  writeCall: vi.fn<(input: { meetingId: string; shorter: boolean }) => Promise<ChatRecapAnswer>>(),
  copyTextCall: vi.fn<(text: string, env: CopyEnv) => Promise<boolean>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const meetingId = typeof opts?.input?.meetingId === 'string' ? opts.input.meetingId : undefined;
            const queryKey = meetingId && route === 'meetings.chatRecap.status' ? [...path, meetingId] : path;
            return {
              queryKey,
              queryFn: () => {
                const cached = client.current.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const meetingId = typeof opts?.input?.meetingId === 'string' ? opts.input.meetingId : undefined;
            return meetingId && route === 'meetings.chatRecap.status' ? [...path, meetingId] : path;
          };
        }
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.chatRecap.write') return client.writeCall;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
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

vi.mock('../src/lib/minutes-link.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/minutes-link.ts')>();
  return {
    ...actual,
    copyText: (text: string, env: CopyEnv) => client.copyTextCall(text, env),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createContext, createElement: h, isValidElement, useContext, useState } = await import('react');
  const DialogCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const active = open ?? internalOpen;
      const setOpen = (next: boolean) => {
        setInternalOpen(next);
        onOpenChange?.(next);
      };
      return h(DialogCtx.Provider, { value: { open: active, setOpen } }, children);
    },
    DialogTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) => {
      const ctx = useContext(DialogCtx);
      if (isValidElement(render)) {
        return cloneElement(
          render as ReactElement<{ onClick?: () => void }>,
          { onClick: () => ctx.setOpen(!ctx.open) },
          children,
        );
      }
      return h('button', { type: 'button', onClick: () => ctx.setOpen(!ctx.open) }, children);
    },
    DialogContent: ({
      children,
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(DialogCtx);
      if (!ctx.open) return null;
      return h(
        'div',
        { role: 'dialog', ...rest },
        children,
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'chat-recap-dialog-close',
            'aria-label': closeLabel ?? 'Close',
            onClick: () => ctx.setOpen(false),
          },
          closeLabel ?? 'Close',
        ),
      );
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ChatRecapBody, MeetingChatRecap, chatRecapRunCodeOf, copyRecap } = await import('../src/components/meeting-chat-recap.tsx');

const escaped = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

const LINES = ['• Chốt ngân sách chiến dịch tháng 12.', '• Giữ lịch phát hành vào thứ sáu.', '• Gửi báo giá cho khách A (Lan, thứ năm)', '• Rà soát tài liệu ra mắt (An, thứ sáu)'];
const M1 = '00000000-0000-4000-8000-000000010486';
const M2 = '00000000-0000-4000-8000-000000010487';

const status = (over: Partial<ChatRecapStatus> = {}): ChatRecapStatus => ({
  meetingId: 'm1',
  ready: true,
  notReadyReason: null,
  lines: LINES,
  shortLines: LINES.slice(0, 3),
  total: 4,
  available: true,
  reason: null,
  estimate: { inputTokens: 1500, outputTokens: 300, cost: '0.0042' },
  ...over,
});

function renderButton(data: ChatRecapStatus | null, locale: 'en' | 'vi' = 'en', meetingId = 'm1') {
  if (data) client.current.setQueryData(['meetings', 'chatRecap', 'status', meetingId], data);
  else client.current.removeQueries({ queryKey: ['meetings', 'chatRecap', 'status', meetingId] });
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <MeetingChatRecap meetingId={meetingId} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function renderBody(over: { status?: ChatRecapStatus; answer?: ChatRecapAnswer; shorter?: boolean; copied?: boolean; copyFailed?: boolean; running?: boolean; error?: string | null; editedText?: string | null; onReset?: () => void } = {}, locale: 'en' | 'vi' = 'en') {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <ChatRecapBody
        status={over.status ?? status()}
        answer={over.answer}
        shorter={over.shorter ?? false}
        running={over.running ?? false}
        copied={over.copied ?? false}
        copyFailed={over.copyFailed ?? false}
        error={over.error ?? null}
        editedText={over.editedText}
        onReset={over.onReset}
        onAsk={() => undefined}
        onToggleShorter={() => undefined}
        onCopy={() => undefined}
      />
    </I18nProvider>,
  );
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function fieldValue(node: FakeDomNode | null | undefined): string {
  if (!node) return '';
  if (node.value !== '') return node.value;
  const def = (node as unknown as { defaultValue?: string }).defaultValue;
  return typeof def === 'string' ? def : '';
}

function dispatchKeyDown(
  node: FakeDomNode,
  opts: { key: string; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; keyCode?: number },
): void {
  node.dispatchEvent({
    type: 'keydown',
    key: opts.key,
    ctrlKey: Boolean(opts.ctrlKey),
    metaKey: Boolean(opts.metaKey),
    isComposing: Boolean(opts.isComposing),
    keyCode: opts.keyCode ?? 0,
    bubbles: true,
    cancelable: true,
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('MeetingChatRecap button (#8896)', () => {
  it('shows the button only when there is something to recap and rejects mismatched meetingId', () => {
    expect(renderButton(null)).toBe('');
    expect(renderButton(status({ meetingId: 'other-meeting' }), 'en', 'm1')).toBe('');
    expect(renderButton(status({ ready: false, notReadyReason: 'not_published', lines: [], shortLines: [], total: 0, available: false }))).toBe('');
    expect(renderButton(status({ ready: false, notReadyReason: 'redacted', lines: [], shortLines: [], total: 0, available: false }))).toBe('');
    expect(renderButton(status({ ready: false, notReadyReason: 'empty', lines: [], shortLines: [], total: 0, available: false }))).toBe('');
    const html = renderButton(status());
    expect(html).toContain('data-testid="meeting-chat-recap"');
    expect(html).toContain(escaped(en.meetings.chatRecap.open));
    expect(renderButton(status(), 'vi')).toContain('Tóm tắt cho nhóm chat');
  });

  it('shows the button with AI off, forbidden or out of budget: the code-built list does not need AI', () => {
    for (const reason of ['off', 'forbidden', 'paused', 'budget'] as const) {
      expect(renderButton(status({ available: false, reason, estimate: null })), reason).toContain(escaped(en.meetings.chatRecap.open));
    }
  });
});

describe('ChatRecapBody (#8896)', () => {
  it('shows the code-built list, the Copy and Shorter buttons, and asking AI with its estimate', () => {
    const html = renderBody();
    expect(html).toContain('data-testid="chat-recap-lines"');
    for (const line of LINES) expect(html).toContain(escaped(line));
    expect(html).toContain(escaped(en.meetings.chatRecap.codeBuilt));
    expect(html).toContain('data-testid="chat-recap-copy"');
    expect(html).toContain(en.meetings.chatRecap.copy);
    expect(html).toContain('data-testid="chat-recap-shorter"');
    expect(html).toContain(en.meetings.chatRecap.shorter);
    expect(html).toContain('data-testid="chat-recap-ask"');
    expect(html).toContain(en.meetings.chatRecap.askAi);
    expect(html).toContain('data-testid="chat-recap-estimate"');
    expect(html).not.toContain('data-testid="chat-recap-cut"');
    expect(html).not.toContain(escaped(en.meetings.chatRecap.fromAi));
  });

  it('shows the short list when shorter, with the way back to the full one, and says when the recap is cut', () => {
    const html = renderBody({ shorter: true, status: status({ total: 9 }) });
    expect(html).toContain(escaped(LINES[2] as string));
    expect(html).not.toContain(escaped(LINES[3] as string));
    expect(html).toContain(en.meetings.chatRecap.fuller);
    expect(html).toContain('data-testid="chat-recap-cut"');
    expect(html).toContain('Showing 3 of 9 items');
  });

  it('shows the lines the checked AI wording wrote, labelled as AI\'s, in place of the built list', () => {
    const html = renderBody({ answer: { state: 'written', errorCode: null, lines: ['• Nhóm chốt ngân sách tháng 12.', '• An rà soát tài liệu ra mắt.'], total: 4, dropped: 0 } });
    expect(html).toContain(escaped(en.meetings.chatRecap.fromAi));
    expect(html).toContain(escaped(en.meetings.chatRecap.aiNote));
    expect(html).toContain('• An rà soát tài liệu ra mắt.');
    expect(html).not.toContain(escaped(LINES[0] as string));
    expect(html).toContain(en.meetings.chatRecap.askAgain);
  });

  it('shows the built list with the reason when the AI answer fell back', () => {
    const html = renderBody({ answer: { state: 'fallback', errorCode: 'CHAT_RECAP_TIMEOUT', lines: LINES, total: 4, dropped: 0 } });
    expect(html).toContain(escaped(en.meetings.chatRecap.fallbackNote));
    expect(html).toContain('data-testid="chat-recap-code"');
    expect(html).toContain(escaped(en.meetings.chatRecap.codes.CHAT_RECAP_TIMEOUT));
    expect(html).toContain(escaped(LINES[0] as string));
    // A line that failed a check and no error code: the note only.
    const checked = renderBody({ answer: { state: 'fallback', errorCode: null, lines: LINES, total: 4, dropped: 2 } });
    expect(checked).toContain(escaped(en.meetings.chatRecap.fallbackNote));
    expect(checked).not.toContain('data-testid="chat-recap-code"');
  });

  it('does not offer AI when it is not available, and says why', () => {
    const forbidden = renderBody({ status: status({ available: false, reason: 'forbidden', estimate: null }) });
    expect(forbidden).not.toContain('data-testid="chat-recap-ask"');
    expect(forbidden).not.toContain('data-testid="chat-recap-estimate"');
    expect(forbidden).toContain(escaped(en.meetings.chatRecap.blockedForbidden));
    expect(renderBody({ status: status({ available: false, reason: 'paused', estimate: null }) })).toContain(escaped(en.meetings.chatRecap.blockedPaused));
    expect(renderBody({ status: status({ available: false, reason: 'budget', estimate: null }) })).toContain(escaped(en.meetings.chatRecap.blockedBudget));
    // Off: nothing to explain, the list simply has no AI button.
    const off = renderBody({ status: status({ available: false, reason: 'off', estimate: null }) });
    expect(off).not.toContain('data-testid="chat-recap-ask"');
    expect(off).not.toContain('data-testid="chat-recap-blocked"');
  });

  it('shows Copy done, a failed copy and a running ask with separate role="alert" and role="status" regions', () => {
    expect(renderBody({ copied: true })).toContain(en.meetings.chatRecap.copied);
    const failedHtml = renderBody({ copyFailed: true, error: 'Boom' });
    expect(failedHtml).toContain(escaped(en.meetings.chatRecap.copyError));
    expect(failedHtml).toContain('Boom');
    expect(failedHtml).toContain('data-testid="chat-recap-errors"');
    expect(failedHtml).toContain('role="alert"');
    expect(renderBody({ running: true })).toContain(escaped(en.meetings.chatRecap.running));
  });

  it('generates unique useId() editor IDs across multiple instances and binds Label htmlFor to Textarea id', () => {
    setActiveLocale('en');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <ChatRecapBody
          status={status()}
          answer={undefined}
          shorter={false}
          running={false}
          copied={false}
          copyFailed={false}
          error={null}
          onAsk={() => undefined}
          onToggleShorter={() => undefined}
          onCopy={() => undefined}
        />
        <ChatRecapBody
          status={status()}
          answer={undefined}
          shorter={false}
          running={false}
          copied={false}
          copyFailed={false}
          error={null}
          onAsk={() => undefined}
          onToggleShorter={() => undefined}
          onCopy={() => undefined}
        />
      </I18nProvider>,
    );
    expect(html).not.toContain('chat-recap-editor');
    const forMatches = [...html.matchAll(/for="([^"]+)"/g)].map((m) => m[1]);
    const idMatches = [...html.matchAll(/<textarea[^>]*\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(forMatches).toHaveLength(2);
    expect(idMatches).toHaveLength(2);
    expect(forMatches[0]).toBe(idMatches[0]);
    expect(forMatches[1]).toBe(idMatches[1]);
    expect(idMatches[0]).not.toBe(idMatches[1]);
  });

  it('reads in Vietnamese: the estimate in tokens and cost, the copy button and the AI note', () => {
    const html = renderBody({}, 'vi');
    expect(html).toContain('1.800 token (khoảng 0,0042)');
    expect(html).toContain(viMessages.meetings.chatRecap.copy);
    expect(html).toContain(viMessages.meetings.chatRecap.shorter);
    const written = renderBody({ answer: { state: 'written', errorCode: null, lines: ['• Nhóm chốt ngân sách tháng 12.'], total: 4, dropped: 0 } }, 'vi');
    expect(written).toContain(escaped(viMessages.meetings.chatRecap.aiNote));
  });
});

describe('copyRecap (#8896, #10486)', () => {
  it('writes the lines, one to a line, and reports success', async () => {
    const writeText = vi.fn(async () => undefined);
    expect(await copyRecap(LINES, { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledWith(LINES.join('\n'));
  });

  it('returns false without touching clipboard when lines are empty or whitespace-only', async () => {
    const writeText = vi.fn(async () => undefined);
    expect(await copyRecap([], { writeText })).toBe(false);
    expect(await copyRecap(['', '   ', '\t'], { writeText })).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('reports failure when the clipboard is missing or refuses', async () => {
    expect(await copyRecap(LINES, undefined)).toBe(false);
    expect(await copyRecap(LINES, { writeText: async () => Promise.reject(new Error('denied')) })).toBe(false);
  });

  it('names the codes it words and falls back to the default for any other', () => {
    expect(chatRecapRunCodeOf('CHAT_RECAP_TIMEOUT')).toBe('CHAT_RECAP_TIMEOUT');
    expect(chatRecapRunCodeOf('AI_BUDGET_EXHAUSTED')).toBe('AI_BUDGET_EXHAUSTED');
    expect(chatRecapRunCodeOf('SOMETHING_ELSE')).toBe('default');
    expect(chatRecapRunCodeOf(null)).toBe('default');
  });
});

describe('MeetingChatRecap mounted DOM hardening (#10486)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.current.clear();
    client.writeCall.mockReset();
    client.copyTextCall.mockReset();
  });

  beforeEach(() => {
    vi.useRealTimers();
    setActiveLocale('vi');
    client.copyTextCall.mockResolvedValue(true);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi', useStrictMode = false) {
    setActiveLocale(locale);
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      body,
      container,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          const wrapped = (
            <QueryClientProvider client={client.current}>
              <I18nProvider>{nextNode}</I18nProvider>
            </QueryClientProvider>
          );
          root.render(useStrictMode ? <StrictMode>{wrapped}</StrictMode> : wrapped);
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

  function seedStatus(meetingId: string, over: Partial<ChatRecapStatus> = {}): ChatRecapStatus {
    const next = status({ meetingId, ...over });
    client.current.setQueryData(['meetings', 'chatRecap', 'status', meetingId], next);
    return next;
  }

  it('deduplicates rapid double-clicks on Ask Vy and rapid Ask + Shorter clicks under StrictMode, blocks Ctrl/Cmd+Enter while running, and fences late responses', async () => {
    seedStatus(M1);
    const run1 = createDeferred<ChatRecapAnswer>();
    const run2 = createDeferred<ChatRecapAnswer>();
    client.writeCall.mockReturnValueOnce(run1.promise).mockReturnValueOnce(run2.promise);

    const view = mount(<MeetingChatRecap meetingId={M1} />, 'vi', true);
    await view.render();

    const openBtn = view.container.querySelector('[data-testid="chat-recap-open"]')!;
    expect(openBtn.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(openBtn);
      await flushMicrotasks();
    });

    const askBtn = view.container.querySelector('[data-testid="chat-recap-ask"]')!;
    const shorterBtn = view.container.querySelector('[data-testid="chat-recap-shorter"]')!;
    const textarea = view.container.querySelector('[data-testid="chat-recap-lines"]')!;
    expect(askBtn.className).toContain('max-md:min-h-11');
    expect(shorterBtn.className).toContain('max-md:min-h-11');
    expect(view.container.querySelector('[data-testid="chat-recap-copy"]')?.className).toContain('max-md:min-h-11');
    expect(view.container.querySelector('[data-testid="chat-recap-select-all"]')?.className).toContain('max-md:min-h-11');

    // Synchronous double-click on Ask Vy before React re-renders -> at most 1 metered RPC.
    await act(async () => {
      clickNode(askBtn);
      clickNode(askBtn);
      await flushMicrotasks();
    });
    expect(client.writeCall).toHaveBeenCalledTimes(1);
    expect(client.writeCall).toHaveBeenCalledWith({ meetingId: M1, shorter: false });
    expect(askBtn.disabled).toBe(true);
    expect(shorterBtn.disabled).toBe(true);

    // Ctrl+Enter and Cmd+Enter are blocked while running is true.
    await act(async () => {
      dispatchKeyDown(textarea, { key: 'Enter', ctrlKey: true });
      dispatchKeyDown(textarea, { key: 'Enter', metaKey: true });
      await flushMicrotasks();
    });
    expect(client.copyTextCall).not.toHaveBeenCalled();

    // Resolve run1 so a written AI answer is active on screen.
    await act(async () => {
      run1.resolve({
        state: 'written',
        errorCode: null,
        lines: ['• Vy viết đầy đủ 1.', '• Vy viết đầy đủ 2.'],
        total: 4,
        dropped: 0,
      });
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="chat-recap-tainted-badge"]')).not.toBeNull();
    expect(fieldValue(textarea)).toContain('Vy viết đầy đủ 1.');

    // Once running is false, Ctrl+Enter invokes copy (IME composing still blocked).
    await act(async () => {
      dispatchKeyDown(textarea, { key: 'Enter', ctrlKey: true, isComposing: true });
      await flushMicrotasks();
    });
    expect(client.copyTextCall).not.toHaveBeenCalled();
    await act(async () => {
      dispatchKeyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(client.copyTextCall).toHaveBeenCalledTimes(1);

    // Rapidly click Ask Vy then Shorter synchronously before React re-renders -> fires at most 1 RPC (run2), switches to shorter code-built list, and fences run2's late full-length response.
    await act(async () => {
      clickNode(askBtn);
      clickNode(shorterBtn);
      await flushMicrotasks();
    });
    expect(client.writeCall).toHaveBeenCalledTimes(2);
    expect(shorterBtn.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="chat-recap-tainted-badge"]')).toBeNull();
    expect(fieldValue(textarea)).toBe(LINES.slice(0, 3).join('\n'));

    // Edit text in shorter mode; late resolution of run2 (stale epoch) must NOT overwrite editState or render full-length AI answer.
    await act(async () => {
      setFieldValue(textarea, '• Ghi chú sửa tay bản ngắn');
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="chat-recap-reset"]')?.className).toContain('max-md:min-h-11');

    await act(async () => {
      run2.resolve({
        state: 'written',
        errorCode: null,
        lines: ['• Bản dài trễ từ epoch cũ không được ghi đè.'],
        total: 4,
        dropped: 0,
      });
      await flushMicrotasks();
    });
    expect(fieldValue(textarea)).toBe('• Ghi chú sửa tay bản ngắn');
    expect(view.container.querySelector('[data-testid="chat-recap-tainted-badge"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="chat-recap-edited-badge"]')).not.toBeNull();
  });

  it('invalidates only the scoped meetingId status query on settle, clears stale fallback/error on Shorter toggle, and skips Vy on Shorter toggle when status.available is false', async () => {
    seedStatus(M1);
    seedStatus(M2);

    const view = mount(<MeetingChatRecap meetingId={M1} />);
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-open"]'));
      await flushMicrotasks();
    });

    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    const askBtn = () => view.container.querySelector('[data-testid="chat-recap-ask"]');
    const shorterBtn = () => view.container.querySelector('[data-testid="chat-recap-shorter"]')!;

    // 1. Fallback response invalidates ONLY M1's status query, never M2.
    client.writeCall.mockResolvedValueOnce({
      state: 'fallback',
      errorCode: 'CHAT_RECAP_TIMEOUT',
      lines: LINES,
      total: 4,
      dropped: 0,
    });
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chatRecap', 'status', M1],
      exact: true,
    });
    expect(client.current.getQueryState(['meetings', 'chatRecap', 'status', M2])?.isInvalidated).toBe(false);
    expect(view.container.querySelector('[data-testid="chat-recap-code"]')?.textContent).toContain(
      viMessages.meetings.chatRecap.codes.CHAT_RECAP_TIMEOUT,
    );

    // Toggling shorter clears stale fallback code and does not fire Vy.
    await act(async () => {
      clickNode(shorterBtn());
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="chat-recap-code"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="chat-recap-source"]')?.textContent).toBe(
      viMessages.meetings.chatRecap.codeBuilt,
    );
    expect(client.writeCall).toHaveBeenCalledTimes(1);

    // 2. Thrown error renders in role="alert" OUTSIDE role="status", invalidates ONLY M1, and clears when toggling shorter.
    invalidateSpy.mockClear();
    client.writeCall.mockRejectedValueOnce(new Error('Mất kết nối tạm thời'));
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chatRecap', 'status', M1],
      exact: true,
    });
    const statusRegion = view.container.querySelector('[data-testid="chat-recap-status"]')!;
    expect(statusRegion.getAttribute('role')).toBe('status');
    expect(statusRegion.getAttribute('aria-live')).toBe('polite');
    expect(statusRegion.querySelector('[role="alert"]')).toBeNull();
    const alertEl = view.container.querySelector('[role="alert"]')!;
    expect(alertEl.textContent).toContain('Mất kết nối tạm thời');
    expect(alertEl.parentElement?.getAttribute('role')).toBeNull();

    await act(async () => {
      clickNode(shorterBtn());
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(client.writeCall).toHaveBeenCalledTimes(2);

    // 3. Written answer + status.available === true -> toggling shorter re-asks Vy for the new length.
    invalidateSpy.mockClear();
    client.writeCall
      .mockResolvedValueOnce({
        state: 'written',
        errorCode: null,
        lines: ['• Bản đầy đủ do Vy viết.'],
        total: 4,
        dropped: 0,
      })
      .mockResolvedValueOnce({
        state: 'written',
        errorCode: null,
        lines: ['• Bản ngắn do Vy viết.'],
        total: 4,
        dropped: 0,
      });
    await act(async () => {
      clickNode(askBtn());
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(fieldValue(view.container.querySelector('[data-testid="chat-recap-lines"]'))).toContain('Bản đầy đủ do Vy viết.');

    await act(async () => {
      clickNode(shorterBtn());
      await flushMicrotasks();
    });
    expect(client.writeCall).toHaveBeenCalledTimes(4);
    expect(client.writeCall).toHaveBeenLastCalledWith({ meetingId: M1, shorter: true });
    expect(fieldValue(view.container.querySelector('[data-testid="chat-recap-lines"]'))).toContain('Bản ngắn do Vy viết.');

    // 4. Budget exhausted / kill switch flips status.available -> false: toggling shorter MUST NOT trigger Vy and switches to code-built list.
    seedStatus(M1, { available: false, reason: 'budget', estimate: null });
    await view.render(<MeetingChatRecap meetingId={M1} />);
    expect(askBtn()).toBeNull();
    expect(view.container.querySelector('[data-testid="chat-recap-blocked"]')?.textContent).toContain(
      viMessages.meetings.chatRecap.blockedBudget,
    );

    await act(async () => {
      clickNode(shorterBtn());
      await flushMicrotasks();
    });
    expect(client.writeCall).toHaveBeenCalledTimes(4);
    expect(view.container.querySelector('[data-testid="chat-recap-tainted-badge"]')).toBeNull();
    expect(fieldValue(view.container.querySelector('[data-testid="chat-recap-lines"]'))).toBe(LINES.join('\n'));
  });

  it('fences stale in-flight Vy success and error callbacks across meeting switches (M1 -> M2 -> M1) and unmount', async () => {
    seedStatus(M1);
    seedStatus(M2, { lines: ['• Cuộc họp 2 dòng 1'], shortLines: ['• Cuộc họp 2 dòng 1'], total: 1 });
    const runM1 = createDeferred<ChatRecapAnswer>();
    const runM1Err = createDeferred<ChatRecapAnswer>();
    const runM2Unmount = createDeferred<ChatRecapAnswer>();
    client.writeCall
      .mockReturnValueOnce(runM1.promise)
      .mockReturnValueOnce(runM1Err.promise)
      .mockReturnValueOnce(runM2Unmount.promise);

    const view = mount(<MeetingChatRecap meetingId={M1} />);
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-open"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-ask"]'));
      await flushMicrotasks();
    });

    // Switch M1 -> M2 -> M1 while runM1 is still in flight; open dialog and edit text on M1.
    await view.render(<MeetingChatRecap meetingId={M2} />);
    expect(view.container.querySelector('[data-testid="chat-recap-lines"]')).toBeNull();

    await view.render(<MeetingChatRecap meetingId={M1} />);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-open"]'));
      await flushMicrotasks();
    });
    const textarea = view.container.querySelector('[data-testid="chat-recap-lines"]')!;
    await act(async () => {
      setFieldValue(textarea, '• Nội dung mới sau khi quay lại M1');
      await flushMicrotasks();
    });

    // Late resolution of old epoch on M1 must never overwrite editState or show tainted badge.
    await act(async () => {
      runM1.resolve({
        state: 'written',
        errorCode: null,
        lines: ['• Phản hồi cũ của M1 không được đè.'],
        total: 4,
        dropped: 0,
      });
      await flushMicrotasks();
    });
    expect(fieldValue(textarea)).toBe('• Nội dung mới sau khi quay lại M1');
    expect(view.container.querySelector('[data-testid="chat-recap-tainted-badge"]')).toBeNull();

    // Start another run on M1, switch to M2, reject old M1 run -> stale error must never appear on M2.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-ask"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingChatRecap meetingId={M2} />);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-open"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      runM1Err.reject(new Error('Lỗi cũ từ M1'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Lỗi cũ từ M1');

    // Start a run on M2, unmount while in flight, then settle -> fenced without state errors and still marks M2 status stale.
    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-ask"]'));
      await flushMicrotasks();
    });
    await view.unmount();
    await act(async () => {
      runM2Unmount.resolve({
        state: 'written',
        errorCode: null,
        lines: ['• Phản hồi trễ sau khi unmount.'],
        total: 1,
        dropped: 0,
      });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'chatRecap', 'status', M2],
      exact: true,
    });
  });

  it('serializes concurrent copies, catches copy rejections without unhandled errors, cleans copy timer on dialog close, and re-announces repeated Select all clicks', async () => {
    vi.useFakeTimers();
    seedStatus(M1);

    const view = mount(<MeetingChatRecap meetingId={M1} />);
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-open"]'));
      await flushMicrotasks();
    });

    const textarea = view.container.querySelector('[data-testid="chat-recap-lines"]') as FakeDomNode & {
      select?: ReturnType<typeof vi.fn>;
    };
    const selectSpy = vi.fn();
    textarea.select = selectSpy;

    // 1. Serialize overlapping copy clicks with copyInFlightRef.
    const pendingCopy = createDeferred<boolean>();
    client.copyTextCall.mockReturnValueOnce(pendingCopy.promise);
    const copyBtn = view.container.querySelector('[data-testid="chat-recap-copy"]')!;
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(client.copyTextCall).toHaveBeenCalledTimes(1);

    // Resolve first copy -> shows copied status and starts 2.5s timer.
    await act(async () => {
      pendingCopy.resolve(true);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="chat-recap-copied-status"]')).not.toBeNull();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    // 2. Closing the dialog cancels the pending 2.5s copy timer and clears copied state.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-dialog-close"]'));
      await flushMicrotasks();
    });
    expect(vi.getTimerCount()).toBe(0);

    // Re-open dialog -> copied state is cleanly reset; advancing timers has no stale effect.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-open"]'));
      vi.advanceTimersByTime(3000);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="chat-recap-copied-status"]')).toBeNull();

    // 3. Copy rejection is caught cleanly without unhandled rejection, renders in role="alert" outside role="status", focuses/selects textarea, and releases lock.
    const textareaAfterReopen = view.container.querySelector('[data-testid="chat-recap-lines"]') as FakeDomNode & {
      select?: ReturnType<typeof vi.fn>;
    };
    const selectSpy2 = vi.fn();
    textareaAfterReopen.select = selectSpy2;

    client.copyTextCall.mockRejectedValueOnce(new Error('execCopy threw'));
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-copy"]'));
      await flushMicrotasks();
    });
    const statusRegion = view.container.querySelector('[data-testid="chat-recap-status"]')!;
    expect(statusRegion.querySelector('[role="alert"]')).toBeNull();
    const copyAlert = view.container.querySelector('[role="alert"]')!;
    expect(copyAlert.textContent).toContain(viMessages.meetings.chatRecap.copyError);
    expect(selectSpy2).toHaveBeenCalled();

    // Lock was released after rejection, so next copy click succeeds.
    client.copyTextCall.mockResolvedValueOnce(true);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="chat-recap-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="chat-recap-copied-status"]')).not.toBeNull();

    // 4. Repeated Select all clicks remount the polite status node so assistive tech re-announces.
    const selectAllBtn = view.container.querySelector('[data-testid="chat-recap-select-all"]')!;
    selectSpy2.mockClear();
    await act(async () => {
      clickNode(selectAllBtn);
      await flushMicrotasks();
    });
    const firstSelectStatusNode = view.container.querySelector('[data-testid="chat-recap-select-status"]');
    expect(firstSelectStatusNode?.textContent).toBe(viMessages.meetings.chatRecap.selectedStatus);
    expect(selectSpy2).toHaveBeenCalledTimes(1);

    await act(async () => {
      clickNode(selectAllBtn);
      await flushMicrotasks();
    });
    const secondSelectStatusNode = view.container.querySelector('[data-testid="chat-recap-select-status"]');
    expect(secondSelectStatusNode?.textContent).toBe(viMessages.meetings.chatRecap.selectedStatus);
    expect(secondSelectStatusNode).not.toBe(firstSelectStatusNode);
    expect(selectSpy2).toHaveBeenCalledTimes(2);
  });
});
