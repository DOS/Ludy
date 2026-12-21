// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted-DOM keyboard focus tests for conversation inbox confirmations and retention settings (#2358):
// verifies focus moves into inline confirmations on open (to Cancel for destructive confirms, or first input for inline forms),
// returns to the trigger on cancel/Escape/confirm, and moves to the mounted status tabs after erasing a customer's thread.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationDetail, ConversationMessage, ConversationSummary } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { InboxSearch } from '../src/lib/conversation-inbox.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  split: true,
  listConversations: [] as ConversationSummary[],
  deferDialogClose: false,
  finishDialogClose: null as (() => void) | null,
  setRetention: vi.fn<(args: { retentionMonths: 6 | 12 | 24 | null }) => Promise<unknown>>(),
  rotateAddress: vi.fn<(args: { idempotencyKey: string }) => Promise<unknown>>(),
  eraseContact: vi.fn<(args: { conversationId: string; messageId?: string; confirm: true; idempotencyKey: string }) => Promise<{ threads: number; messages: number }>>(),
  replyPrivately: vi.fn<(args: { messageId: string; body: string }) => Promise<{ conversationId: string }>>(),
  linkContact: vi.fn<(args: { conversationId: string; partyId: string | null }) => Promise<unknown>>(),
  sandboxComment: vi.fn<(args: { connectionId: string; postId: string; text: string; fromName: string }) => Promise<unknown>>(),
  followUp: vi.fn<(args: unknown) => Promise<unknown>>(),
  isStepUp: (error: unknown) => (error as { code?: string } | null)?.code === 'STEP_UP_REQUIRED',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => {
              const cached = testState.qc.getQueryData(path);
              if (cached !== undefined) return Promise.resolve(cached);
              const route = path.join('.');
              if (route === 'conversations.tasks') return Promise.resolve({ tasks: [] });
              if (route === 'conversations.autoDraft') return Promise.resolve({ autoDraft: false });
              if (route === 'chart.get') return Promise.resolve({ positions: [] });
              return Promise.resolve([]);
            },
          });
        }
        if (prop === 'infiniteOptions') {
          return () => ({
            queryKey: path,
            initialPageParam: undefined,
            getNextPageParam: () => undefined,
            queryFn: () => Promise.resolve({ conversations: testState.listConversations, more: false }),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: { onSuccess?: (data: unknown, vars: unknown) => void }) => ({
            mutationFn: async (input: unknown) => {
              const route = path.join('.');
              if (route === 'org.rotateConversationAddress') return testState.rotateAddress(input as { idempotencyKey: string });
              if (route === 'org.issueConversationAddress') return {};
              if (route === 'conversations.followUp') return testState.followUp(input);
              return {};
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    client: {
      conversations: {
        setRetention: (args: { retentionMonths: 6 | 12 | 24 | null }) => testState.setRetention(args),
        eraseContact: (args: { conversationId: string; messageId?: string; confirm: true; idempotencyKey: string }) => testState.eraseContact(args),
        replyPrivately: (args: { messageId: string; body: string }) => testState.replyPrivately(args),
        linkContact: (args: { conversationId: string; partyId: string | null }) => testState.linkContact(args),
        contactMatches: async () => ({ ai: 'off', candidates: [{ partyId: 'p1', name: 'Lan Nguyen', reason: 'name' }] }),
        markRead: async () => ({}),
        sandboxComment: (args: { connectionId: string; postId: string; text: string; fromName: string }) => testState.sandboxComment(args),
      },
      parties: {
        create: async () => ({ partyId: 'p-new' }),
      },
    },
    queryClient: testState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) => testState.isStepUp(e),
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'social'], channels: { oauth: [], sandbox: true } }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'social'],
}));

vi.mock('../src/lib/media.ts', () => ({
  INBOX_SPLIT_UP: '(min-width: 1280px)',
  useMediaQuery: () => testState.split,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/components/two-factor.tsx', async () => {
  const { useLayoutEffect, useRef } = await import('react');
  return {
    StepUpPrompt: ({ action, onCancel }: { action: string; onVerified: () => void; onCancel?: () => void }) => {
      const inputRef = useRef<HTMLInputElement>(null);
      useLayoutEffect(() => {
        inputRef.current?.focus();
      }, []);
      return (
        <div data-testid="step-up-prompt" aria-label={action}>
          <input ref={inputRef} data-testid="step-up-code" />
          {onCancel && (
            <button type="button" data-testid="step-up-cancel" onClick={onCancel}>
              Cancel step-up
            </button>
          )}
        </div>
      );
    },
  };
});

vi.mock('../src/components/send-to-triage-dialog.tsx', () => ({
  SendToTriageDialog: () => null,
}));

vi.mock('../src/components/roadmap-signal-modal.tsx', () => ({
  RoadmapSignalModal: () => null,
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, useContext, useState } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: (v: string) => void }>({ value: '' });
  return {
    Tabs: ({ value, defaultValue, onValueChange, children }: { value?: string; defaultValue?: string; onValueChange?: (v: string) => void; children?: ReactNode }) => {
      const [internal, setInternal] = useState(defaultValue ?? '');
      const current = value ?? internal;
      const handleChange = (next: string) => {
        if (value === undefined) setInternal(next);
        onValueChange?.(next);
      };
      return (
        <TabsCtx.Provider value={{ value: current, onValueChange: handleChange }}>
          <div data-slot="tabs">{children}</div>
        </TabsCtx.Provider>
      );
    },
    TabsList: ({ children, className, ...rest }: { children?: ReactNode; className?: string } & Record<string, unknown>) => (
      <div role="tablist" className={className} {...rest}>
        {children}
      </div>
    ),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return (
        <button type="button" role="tab" aria-selected={ctx.value === value} onClick={() => ctx.onValueChange?.(value)} {...rest}>
          {children}
        </button>
      );
    },
    TabsContent: ({ value, keepMounted, children, ...rest }: { value: string; keepMounted?: boolean; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      const active = ctx.value === value;
      if (!active && !keepMounted) return null;
      return (
        <div role="tabpanel" hidden={!active} {...rest}>
          {children}
        </div>
      );
    },
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    Popover: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as React.ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  };
});

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const MenuCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <MenuCtx.Provider value={{ open, setOpen }}>{children}</MenuCtx.Provider>;
    },
    DropdownMenuTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as React.ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    DropdownMenuContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return ctx.open ? <div role="menu" {...rest}>{children}</div> : null;
    },
    DropdownMenuItem: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClick?.();
            ctx.setOpen(false);
          }}
          {...rest}
        >
          {children}
        </button>
      );
    },
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createContext, createElement, isValidElement, useContext, useLayoutEffect, useRef, useState } = await import('react');
  const DialogCtx = createContext<{
    open: boolean;
    setOpen: (next: boolean) => void;
    finalFocusRef: { current: unknown };
    defaultFocusTargetRef: { current: unknown };
  }>({
    open: false,
    setOpen: () => undefined,
    finalFocusRef: { current: undefined },
    defaultFocusTargetRef: { current: undefined },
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
      const [closing, setClosing] = useState(false);
      const finalFocusRef = useRef<unknown>(undefined);
      const defaultFocusTargetRef = useRef<unknown>(undefined);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const runFinalFocus = () => {
        const ff = finalFocusRef.current;
        const resolved = typeof ff === 'function' ? (ff as (t: string) => unknown)('keyboard') : ff;
        if (resolved === false) return;
        const focusable = resolved === true || resolved === undefined ? defaultFocusTargetRef.current : resolved;
        if (focusable && typeof focusable === 'object') {
          const target = 'current' in focusable ? (focusable as { current: unknown }).current : focusable;
          if (target && typeof target === 'object' && 'focus' in target && typeof (target as { focus?: unknown }).focus === 'function') {
            (target as { focus: () => void }).focus();
          }
        }
      };
      const setOpen = (next: boolean) => {
        if (!next && testState.deferDialogClose) {
          setClosing(true);
          onOpenChange?.(false);
          testState.finishDialogClose = () => {
            testState.finishDialogClose = null;
            setClosing(false);
            if (open === undefined) setInternalOpen(false);
            runFinalFocus();
          };
          return;
        }
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
        if (!next) runFinalFocus();
      };
      return createElement(DialogCtx.Provider, { value: { open: isOpen || closing, setOpen, finalFocusRef, defaultFocusTargetRef } }, children);
    },
    DialogTrigger: ({ render, disabled, children }: { render?: ReactNode; disabled?: boolean; children?: ReactNode }) => {
      const { setOpen, defaultFocusTargetRef } = useContext(DialogCtx);
      const captureTrigger = (e: unknown) => {
        const currentTarget = (e as { currentTarget?: unknown } | null)?.currentTarget;
        if (currentTarget) defaultFocusTargetRef.current = currentTarget;
      };
      if (isValidElement(render)) {
        const typedRender = render as ReactElement<{ onClick?: (e: unknown) => void; disabled?: boolean; children?: ReactNode }>;
        const prevClick = typedRender.props.onClick;
        const nextProps = {
          disabled: Boolean(disabled || typedRender.props.disabled),
          onClick: (e: unknown) => {
            captureTrigger(e);
            prevClick?.(e);
            if (!disabled && !typedRender.props.disabled) setOpen(true);
          },
        };
        return children !== undefined ? cloneElement(typedRender, nextProps, children) : cloneElement(typedRender, nextProps);
      }
      return createElement(
        'button',
        {
          type: 'button',
          disabled: Boolean(disabled),
          onClick: (e: unknown) => {
            captureTrigger(e);
            setOpen(true);
          },
        },
        children,
      );
    },
    DialogContent: ({ children, closeLabel: _c, variant, finalFocus, ...rest }: Record<string, unknown> & { children?: ReactNode }) => {
      const { open, setOpen, finalFocusRef } = useContext(DialogCtx);
      const contentRef = useRef<HTMLDivElement>(null);
      finalFocusRef.current = finalFocus;
      useLayoutEffect(() => {
        if (!open) return;
        const firstButton = contentRef.current?.querySelector<HTMLElement>('button');
        firstButton?.focus();
      }, [open]);
      return open
        ? createElement(
            'div',
            {
              ref: contentRef,
              role: 'dialog',
              'data-slot': 'dialog-content',
              ...(variant !== undefined ? { 'data-variant': String(variant) } : {}),
              onKeyDown: (e: { key: string; preventDefault: () => void; stopPropagation: () => void }) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setOpen(false);
                }
              },
              ...rest,
            },
            children,
          )
        : null;
    },
    DialogHeader: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) => createElement('div', rest, children),
    DialogTitle: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) => createElement('h2', rest, children),
    DialogDescription: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) => createElement('p', rest, children),
    DialogFooter: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) => createElement('div', rest, children),
    DialogClose: ({ render, onClick, children, ...rest }: Record<string, unknown> & { render?: ReactNode; onClick?: (e: unknown) => void; children?: ReactNode }) => {
      const { setOpen } = useContext(DialogCtx);
      const handleClick = (e: unknown) => {
        onClick?.(e);
        setOpen(false);
      };
      if (isValidElement(render)) {
        const typedRender = render as ReactElement<{ onClick?: (e: unknown) => void; children?: ReactNode }>;
        const prevClick = typedRender.props.onClick;
        return cloneElement(
          typedRender,
          {
            ...rest,
            onClick: (e: unknown) => {
              prevClick?.(e);
              handleClick(e);
            },
          },
          children,
        );
      }
      return createElement('button', { type: 'button', ...rest, onClick: handleClick }, children);
    },
  };
});

function patchDomGlobals(body: FakeDomNode): () => void {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, { had: boolean; value: unknown }>();
  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, { had: key in globalThis, value: g[key] });
    g[key] = value;
  };
  setGlobal('addEventListener', () => undefined);
  setGlobal('removeEventListener', () => undefined);
  setGlobal('scrollTo', () => undefined);
  setGlobal('getComputedStyle', () => ({
    overflowY: 'visible',
    direction: 'ltr',
    animationName: 'none',
    animationDuration: '0s',
    transitionDuration: '0s',
    getPropertyValue: (prop: string) =>
      prop === 'animation-name'
        ? 'none'
        : prop === 'animation-duration' || prop === 'transition-duration'
          ? '0s'
          : '',
  }));

  // Set oninput/onchange on document before importing react-dom/client so React 19 does not fall back to the IE8 input polyfill on keydown.
  const doc = g.document as Record<string, unknown>;
  doc.oninput = null;
  doc.onchange = null;
  doc.querySelector = (selector: string) => body.querySelector(selector);
  doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);

  return () => {
    for (const [key, entry] of saved) {
      if (entry.had) g[key] = entry.value;
      else delete g[key];
    }
  };
}

// Bootstrap react-dom/client and components while a scoped DOM is installed so useIsomorphicLayoutEffect binds to useLayoutEffect
// and React 19 detects native input/change events.
const bootstrapHarness = createScopedDomHarness();
const bootstrapBody = bootstrapHarness.installScopedDom();
const restoreBootstrapGlobals = patchDomGlobals(bootstrapBody);
const { createRoot } = await import('react-dom/client');
const { focusConversationStatusTab, focusElement, handleInlineEscape, isFocusLost } = await import('../src/lib/conversation-focus.ts');
const { ConversationRetentionCard } = await import('../src/components/conversation-retention.tsx');
const { EmailAddressCard } = await import('../src/components/conversation-email-address.tsx');
const { PersonalDataSection } = await import('../src/components/conversation-erase.tsx');
const { ConversationInbox, MessageRow, SandboxCommentButton } = await import('../src/components/conversation-inbox.tsx');
const { InboxScreen } = await import('../src/components/conversation-inbox-screen.tsx');
const { ContactPanel, ContactSuggestions } = await import('../src/components/conversation-contact-panel.tsx');
restoreBootstrapGlobals();
await bootstrapHarness.teardownScopedDom();

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

function describeNode(node: unknown): string {
  if (node === null) return 'null';
  if (node === undefined) return 'undefined';
  if (node instanceof FakeDomNode) {
    const testId = node.getAttribute('data-testid');
    const id = node.id;
    return `<${node.tagName.toLowerCase()}${id ? `#${id}` : ''}${testId ? `[data-testid="${testId}"]` : ''}>`;
  }
  return String(node);
}

function expectFocused(expected: FakeDomNode, context: string): void {
  const actual = activeEl();
  if (actual !== expected) {
    throw new Error(`Expected focus on ${describeNode(expected)} (${context}), but got ${describeNode(actual)}`);
  }
}

function docBody(): unknown {
  return (globalThis.document as unknown as { body: unknown }).body;
}

async function click(el: FakeDomNode) {
  await act(async () => {
    el.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

async function changeSelect(el: FakeDomNode, nextValue: string) {
  await act(async () => {
    // Update option.selected (keeping FakeDomNode._value empty) so React's controlled <select> resets cleanly on re-render.
    for (const opt of el.options) {
      opt.selected = opt.value === nextValue;
    }
    el.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
  });
}

async function pressEscape(el: FakeDomNode, isComposing = false) {
  await act(async () => {
    el.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true, isComposing });
  });
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  });
}

const makeMessage = (over: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'm1',
  seq: 1,
  direction: 'in',
  authorKind: 'contact',
  authorUserId: null,
  authorName: 'Lan Nguyen',
  authorTail: '0001',
  body: 'Hello shop',
  attachments: [],
  sentAt: new Date().toISOString(),
  sendState: null,
  sendErrorCode: null,
  hidden: false,
  hideRequest: null,
  hideErrorCode: null,
  removed: false,
  privateReplyConversationId: null,
  ...over,
});

const makeSummary = (over: Partial<ConversationSummary> = {}): ConversationSummary =>
  ({
    id: 'c1',
    kind: 'comment_thread',
    status: 'new',
    lastSeq: 1,
    unread: false,
    preview: 'Hello shop',
    subject: null,
    senderUnverified: false,
    lastMessageAt: new Date().toISOString(),
    assigneeUserId: null,
    intent: null,
    composing: [],
    channel: { connectionId: 'k1', provider: 'facebook_page', displayName: 'Shop Page' },
    contact: { displayName: 'Lan Nguyen', partyName: null, identityId: 'i1', idTail: '0001', partyId: null, address: null },
    ...over,
  }) as unknown as ConversationSummary;

const makeDetail = (over: { conversation?: Partial<ConversationSummary>; messages?: ConversationMessage[] } = {}): ConversationDetail =>
  ({
    conversation: makeSummary(over.conversation),
    reply: { allowed: true, reason: null },
    messages: over.messages ?? [makeMessage()],
    notes: [],
    others: [],
    draft: null,
    suggestions: [],
    parentId: null,
    gap: null,
  }) as unknown as ConversationDetail;

describe('conversation-focus helpers (#2358)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('focusElement skips disconnected or disabled controls and focuses connected enabled ones', () => {
    const body = domHarness.installScopedDom();
    const detached = new FakeDomNode(1, 'button');
    expect(focusElement(detached as unknown as HTMLElement)).toBe(false);

    const disabledBtn = new FakeDomNode(1, 'button');
    disabledBtn.disabled = true;
    body.appendChild(disabledBtn);
    expect(focusElement(disabledBtn as unknown as HTMLElement)).toBe(false);

    const ariaDisabled = new FakeDomNode(1, 'button');
    ariaDisabled.setAttribute('aria-disabled', 'true');
    body.appendChild(ariaDisabled);
    expect(focusElement(ariaDisabled as unknown as HTMLElement)).toBe(false);

    const live = new FakeDomNode(1, 'button');
    body.appendChild(live);
    expect(focusElement(live as unknown as HTMLElement)).toBe(true);
    expect(activeEl()).toBe(live);
    expect(isFocusLost()).toBe(false);

    body.removeChild(live);
    expect(activeEl()).toBe(docBody());
    expect(isFocusLost()).toBe(true);
  });

  it('handleInlineEscape cancels on Escape unless disabled or IME composing', () => {
    const onCancel = vi.fn();
    const makeEvent = (key: string, isComposing = false) => ({
      key,
      nativeEvent: { isComposing },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });

    const enter = makeEvent('Enter');
    handleInlineEscape(enter, onCancel);
    expect(onCancel).not.toHaveBeenCalled();

    const composing = makeEvent('Escape', true);
    handleInlineEscape(composing, onCancel);
    expect(onCancel).not.toHaveBeenCalled();

    const disabledEsc = makeEvent('Escape');
    handleInlineEscape(disabledEsc, onCancel, true);
    expect(onCancel).not.toHaveBeenCalled();

    const esc = makeEvent('Escape');
    handleInlineEscape(esc, onCancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(esc.stopPropagation).toHaveBeenCalledTimes(1);
  });

  it('focusConversationStatusTab targets the active status tab and falls back to selected or first tab', () => {
    const body = domHarness.installScopedDom();
    const list = new FakeDomNode(1, 'section');
    const tabNew = new FakeDomNode(1, 'button');
    tabNew.setAttribute('role', 'tab');
    tabNew.setAttribute('data-testid', 'conversation-tab-new');
    const tabPending = new FakeDomNode(1, 'button');
    tabPending.setAttribute('role', 'tab');
    tabPending.setAttribute('aria-selected', 'true');
    tabPending.setAttribute('data-testid', 'conversation-tab-pending');
    list.appendChild(tabNew);
    list.appendChild(tabPending);
    body.appendChild(list);

    expect(focusConversationStatusTab(list as unknown as ParentNode, 'new')).toBe(true);
    expect(activeEl()).toBe(tabNew);

    expect(focusConversationStatusTab(list as unknown as ParentNode, 'missing')).toBe(true);
    expect(activeEl()).toBe(tabPending);
  });
});

describe('conversation confirmation keyboard focus flows (#2358)', () => {
  let restoreWindow: (() => void) | null = null;
  const domHarness = createScopedDomHarness(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  afterEach(async () => {
    await testState.qc.cancelQueries();
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.split = true;
    testState.listConversations = [];
    testState.deferDialogClose = false;
    testState.finishDialogClose = null;
    testState.setRetention.mockReset();
    testState.rotateAddress.mockReset();
    testState.eraseContact.mockReset();
    testState.replyPrivately.mockReset();
    testState.linkContact.mockReset();
    testState.sandboxComment.mockReset();
    testState.followUp.mockReset();
  });

  async function mount(node: ReactNode, locale: 'en' | 'vi' = 'en') {
    const body = domHarness.installScopedDom();
    restoreWindow = patchDomGlobals(body);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale={locale} timeZone="UTC" messages={catalog(locale)}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('ConversationRetentionCard focuses Cancel on shorten confirm and returns focus to select on cancel, Escape, and confirm', async () => {
    testState.qc.setQueryData(['conversations', 'retention'], { retentionMonths: 24, isDefault: true });
    testState.setRetention.mockResolvedValue({ retentionMonths: 12 });

    const container = await mount(<ConversationRetentionCard />);
    const select = container.querySelector('[data-testid="conversation-retention-select"]')!;
    // Does not steal focus on mount.
    expect(activeEl()).not.toBe(select);

    // Opening confirmation moves focus to Cancel (safe default) and links aria-describedby.
    select.focus();
    await changeSelect(select, '12');
    const confirmBox = container.querySelector('[data-testid="conversation-retention-confirm"]')!;
    const cancelBtn = container.querySelector('[data-testid="conversation-retention-cancel"]')!;
    const yesBtn = container.querySelector('[data-testid="conversation-retention-yes"]')!;
    expect(confirmBox.getAttribute('role')).toBe('alertdialog');
    expect(confirmBox.getAttribute('aria-describedby')).toBeTruthy();
    expect(cancelBtn.className).toContain('max-sm:min-h-11');
    expect(yesBtn.className).toContain('max-sm:min-h-11');
    expect(activeEl()).toBe(cancelBtn);

    // Clicking Cancel closes confirmation and returns focus to the select (never document.body).
    await click(cancelBtn);
    expect(container.querySelector('[data-testid="conversation-retention-confirm"]')).toBeNull();
    expect(activeEl()).toBe(select);

    // Pressing Escape inside confirmation closes it and returns focus to the select.
    await changeSelect(select, '6');
    const cancelAgain = container.querySelector('[data-testid="conversation-retention-cancel"]')!;
    expect(activeEl()).toBe(cancelAgain);
    await pressEscape(cancelAgain);
    expect(container.querySelector('[data-testid="conversation-retention-confirm"]')).toBeNull();
    expect(activeEl()).toBe(select);

    // Confirming saves and returns focus to the select once the confirmation closes.
    await changeSelect(select, '12');
    const confirmYes = container.querySelector('[data-testid="conversation-retention-yes"]')!;
    confirmYes.focus();
    await click(confirmYes);
    await flush();
    expect(testState.setRetention).toHaveBeenCalledWith({ retentionMonths: 12 });
    expect(container.querySelector('[data-testid="conversation-retention-confirm"]')).toBeNull();
    expect(activeEl()).toBe(select);
  });

  it('EmailAddressCard moves focus to Cancel when rotate trigger unmounts and returns focus to the remounted trigger on cancel, Escape, and confirm', async () => {
    testState.qc.setQueryData(['org', 'get'], {
      role: 'owner',
      inboundAddress: 'in@example.com',
      conversationAddress: 'inbox@example.com',
      members: [],
      permissions: [],
    });
    testState.rotateAddress.mockResolvedValue({});

    const container = await mount(<EmailAddressCard />);
    const rotateBtn = container.querySelector('[data-testid="email-address-rotate"]')!;
    rotateBtn.focus();
    await click(rotateBtn);

    // Trigger unmounted; focus landed on Cancel inside alertdialog instead of falling to document.body.
    expect(container.querySelector('[data-testid="email-address-rotate"]')).toBeNull();
    const cancelBtn = container.querySelector('[data-testid="email-address-rotate-cancel"]')!;
    expect(activeEl()).toBe(cancelBtn);

    // Cancel remounts rotate trigger and returns focus to it.
    await click(cancelBtn);
    const remountedRotate = container.querySelector('[data-testid="email-address-rotate"]')!;
    expect(activeEl()).toBe(remountedRotate);

    // Escape also closes and returns focus to rotate trigger.
    await click(remountedRotate);
    const cancelEsc = container.querySelector('[data-testid="email-address-rotate-cancel"]')!;
    expect(activeEl()).toBe(cancelEsc);
    await pressEscape(cancelEsc);
    const remountedAfterEsc = container.querySelector('[data-testid="email-address-rotate"]')!;
    expect(activeEl()).toBe(remountedAfterEsc);

    // Confirming rotates address, closes alertdialog, and returns focus to rotate trigger.
    await click(remountedAfterEsc);
    const confirmBtn = container.querySelector('[data-testid="email-address-rotate-confirm"]')!;
    confirmBtn.focus();
    await click(confirmBtn);
    await flush();
    expect(testState.rotateAddress).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="email-address-rotate-confirm-dialog"]')).toBeNull();
    expect(activeEl()).toBe(container.querySelector('[data-testid="email-address-rotate"]'));
  });

  it('Erase confirmation focuses Cancel on open, returns to trigger on cancel/error/step-up cancel, and moves to status tabs after contact erase', async () => {
    const detail = makeDetail({
      messages: [
        makeMessage({ id: 'm1', authorName: 'Lan Nguyen', authorTail: '0001' }),
        makeMessage({ id: 'm2', seq: 2, authorName: 'Minh Tran', authorTail: '0002' }),
      ],
    });
    testState.qc.setQueryData(['org', 'get'], { role: 'owner', members: [], permissions: [] });
    testState.qc.setQueryData(['me', 'get'], { userId: 'u1' });
    testState.listConversations = [detail.conversation];
    testState.qc.setQueryData(['conversations', 'list'], { pages: [{ conversations: [detail.conversation], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(['conversations', 'counts'], { new: 1, pending: 0, resolved: 0 });
    testState.qc.setQueryData(['conversations', 'get'], detail);

    const container = await mount(<ConversationInbox kind="comment_thread" />);
    await flush();

    const eraseOpen = container.querySelector('[data-testid="conversation-erase-open"]')!;
    eraseOpen.focus();
    await click(eraseOpen);

    // Dialog opens with focus on Cancel ("Keep").
    const dialog = container.querySelector('[data-slot="dialog-content"]')!;
    const keepBtn = dialog.querySelectorAll('button')[0]!;
    expectFocused(keepBtn, 'erase dialog open');

    // Cancelling returns focus to the erase trigger.
    await click(keepBtn);
    expectFocused(eraseOpen, 'erase dialog cancel');

    // Step-up cancel returns focus to the erase trigger when StepUpPrompt unmounts.
    testState.eraseContact.mockRejectedValueOnce(Object.assign(new Error('MFA required'), { code: 'STEP_UP_REQUIRED' }));
    await click(eraseOpen);
    const confirmStepUp = container.querySelector('[data-slot="dialog-content"]')!.querySelectorAll('button')[1]!;
    await click(confirmStepUp);
    await flush();
    expectFocused(container.querySelector('[data-testid="step-up-code"]')!, 'step-up prompt open');
    await click(container.querySelector('[data-testid="step-up-cancel"]')!);
    await flush();
    expectFocused(eraseOpen, 'step-up prompt cancel');

    // Non-step-up error returns focus to the erase trigger once re-enabled.
    testState.eraseContact.mockRejectedValueOnce(new Error('Network down'));
    await click(eraseOpen);
    const confirmErr = container.querySelector('[data-slot="dialog-content"]')!.querySelectorAll('button')[1]!;
    await click(confirmErr);
    await flush();
    expectFocused(eraseOpen, 'non-step-up erase error');

    // Fast non-step-up error while dialog exit animation is still mounted restores focus via finalFocus on close completion.
    testState.deferDialogClose = true;
    testState.eraseContact.mockRejectedValueOnce(new Error('Fast 500'));
    await click(eraseOpen);
    const confirmFastErr = container.querySelector('[data-slot="dialog-content"]')!.querySelectorAll('button')[1]!;
    confirmFastErr.focus();
    await click(confirmFastErr);
    await flush();
    await act(async () => {
      testState.finishDialogClose?.();
    });
    testState.deferDialogClose = false;
    expectFocused(eraseOpen, 'fast non-step-up erase error on deferred close');

    // Erasing another commenter moves focus to the mounted customer erase button.
    testState.eraseContact.mockResolvedValueOnce({ threads: 0, messages: 1 });
    const authorEraseOpen = container.querySelector('[data-testid="conversation-message-erase-open"]')!;
    authorEraseOpen.focus();
    await click(authorEraseOpen);
    const confirmAuthor = container.querySelector('[data-slot="dialog-content"]')!.querySelectorAll('button')[1]!;
    await click(confirmAuthor);
    await flush();
    expectFocused(eraseOpen, 'author erase success');

    // Successful contact erase unmounts the thread and moves focus to the mounted active status tab.
    testState.eraseContact.mockImplementationOnce(async () => {
      testState.listConversations = [];
      testState.qc.setQueryData(['conversations', 'list'], { pages: [{ conversations: [], more: false }], pageParams: [undefined] });
      return { threads: 1, messages: 1 };
    });
    await click(eraseOpen);
    const confirmContact = container.querySelector('[data-slot="dialog-content"]')!.querySelectorAll('button')[1]!;
    await click(confirmContact);
    await flush();
    const activeTab = container.querySelector('[data-testid="conversation-tab-new"]')!;
    expectFocused(activeTab, 'contact erase success');
  });

  it('InboxScreen on mobile moves focus to the status tab once the list mounts after contact erase', async () => {
    testState.split = false;
    const detail = makeDetail();
    testState.qc.setQueryData(['org', 'get'], { role: 'owner', members: [], permissions: [] });
    testState.qc.setQueryData(['me', 'get'], { userId: 'u1' });
    testState.qc.setQueryData(['channels', 'list'], []);
    testState.listConversations = [detail.conversation];
    testState.qc.setQueryData(['conversations', 'list'], { pages: [{ conversations: [detail.conversation], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(['conversations', 'counts'], { new: 1, pending: 0, resolved: 0 });
    testState.qc.setQueryData(['conversations', 'get'], detail);
    testState.qc.setQueryData(['conversations', 'tasks'], { tasks: [] });
    testState.eraseContact.mockImplementationOnce(async () => {
      testState.listConversations = [];
      testState.qc.setQueryData(['conversations', 'list'], { pages: [{ conversations: [], more: false }], pageParams: [undefined] });
      return { threads: 1, messages: 1 };
    });

    function MobileInboxHarness() {
      const [search, setSearch] = useState<InboxSearch>({ c: 'c1', status: 'pending' });
      return <InboxScreen search={search} onSearch={setSearch} />;
    }

    const container = await mount(<MobileInboxHarness />);
    await flush();
    // On mobile reading view, the list section is not mounted yet.
    expect(container.querySelector('[data-testid="conversation-tab-pending"]')).toBeNull();

    const eraseOpen = container.querySelector('[data-testid="conversation-erase-open"]')!;
    eraseOpen.focus();
    await click(eraseOpen);
    const confirmBtn = container.querySelector('[data-slot="dialog-content"]')!.querySelectorAll('button')[1]!;
    await click(confirmBtn);
    await flush();

    // After erase, reading closes, the list mounts, and focus lands on the active pending status tab.
    const pendingTab = container.querySelector('[data-testid="conversation-tab-pending"]')!;
    expect(pendingTab).not.toBeNull();
    expect(activeEl()).toBe(pendingTab);
  });

  it('MessageRow PrivateReplyForm focuses textarea on open and returns focus to trigger on cancel and Escape', async () => {
    const detail = makeDetail();
    const container = await mount(
      <MessageRow
        message={makeMessage()}
        detail={detail}
        members={[]}
        userId="u1"
        canWrite
        canWriteDirect
        contact="Lan Nguyen"
      />,
    );

    const trigger = container.querySelector('[data-testid="conversation-private-reply-button"]')!;
    trigger.focus();
    await click(trigger);
    const textarea = container.querySelector('[data-testid="conversation-private-reply-text"]')!;
    expect(activeEl()).toBe(textarea);

    await click(container.querySelector('[data-testid="conversation-private-reply-cancel"]')!);
    expect(container.querySelector('[data-testid="conversation-private-reply-text"]')).toBeNull();
    expect(activeEl()).toBe(trigger);

    await click(trigger);
    const textareaEsc = container.querySelector('[data-testid="conversation-private-reply-text"]')!;
    expect(activeEl()).toBe(textareaEsc);
    await pressEscape(textareaEsc);
    expect(container.querySelector('[data-testid="conversation-private-reply-text"]')).toBeNull();
    expect(activeEl()).toBe(trigger);
  });

  it('ContactSuggestions Escape cancels name-only confirmation without losing button focus', async () => {
    const container = await mount(<ContactSuggestions conversationId="c1" lastSeq={1} />);
    await flush();

    const linkBtn = container.querySelector('[data-testid="contact-suggestion-link"]')!;
    const dismissBtn = container.querySelector('[data-testid="contact-suggestion-dismiss"]')!;
    linkBtn.focus();
    await click(linkBtn);
    expect(container.querySelector('[data-testid="contact-name-only-warn"]')).not.toBeNull();

    // Pressing Escape from the adjacent Dismiss button in the same row also cancels confirmation.
    dismissBtn.focus();
    await pressEscape(dismissBtn);
    expect(container.querySelector('[data-testid="contact-name-only-warn"]')).toBeNull();
    expect(activeEl()).toBe(dismissBtn);
  });

  it('ContactPanel create-contact form, ConversationTasks add-task form, and SandboxCommentButton manage focus when triggers unmount', async () => {
    const detail = makeDetail();
    testState.qc.setQueryData(['org', 'get'], { role: 'owner', members: [], permissions: [] });
    testState.qc.setQueryData(['me', 'get'], { userId: 'u1' });
    testState.qc.setQueryData(['conversations', 'get'], detail);
    testState.qc.setQueryData(['conversations', 'tasks'], { tasks: [] });
    testState.qc.setQueryData(['chart', 'get'], { positions: [] });

    const container = await mount(
      <div>
        <ContactPanel conversationId="c1" onOpen={() => undefined} onErased={() => undefined} />
        <SandboxCommentButton connectionId="k1" postId="post1" />
      </div>,
    );
    await flush();

    // Create-contact inline form in ContactPanel.
    const createOpen = container.querySelector('[data-testid="contact-create-open"]')!;
    createOpen.focus();
    await click(createOpen);
    const createInput = container.querySelector('#create-c1')!;
    expect(activeEl()).toBe(createInput);
    await pressEscape(createInput);
    expect(activeEl()).toBe(container.querySelector('[data-testid="contact-create-open"]'));

    // Add-task inline form in ConversationTasks inside ContactPanel.
    const taskAdd = container.querySelector('[data-testid="conversation-task-add"]')!;
    taskAdd.focus();
    await click(taskAdd);
    const taskInput = container.querySelector('#task-title-c1')!;
    expect(activeEl()).toBe(taskInput);
    await pressEscape(taskInput);
    expect(activeEl()).toBe(container.querySelector('[data-testid="conversation-task-add"]'));

    // SandboxCommentButton inline form.
    const sandboxOpen = container.querySelector('[data-testid="sandbox-comment-open"]')!;
    sandboxOpen.focus();
    await click(sandboxOpen);
    const sandboxText = container.querySelector('[data-testid="sandbox-comment-text"]')!;
    expect(activeEl()).toBe(sandboxText);
    await click(container.querySelector('[data-testid="sandbox-comment-cancel"]')!);
    expect(activeEl()).toBe(container.querySelector('[data-testid="sandbox-comment-open"]'));
  });
});

describe('PersonalDataSection standalone author erase target', () => {
  let restoreWindow: (() => void) | null = null;
  const domHarness = createScopedDomHarness(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  afterEach(async () => {
    await testState.qc.cancelQueries();
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.eraseContact.mockReset();
  });

  it('keeps focus on the thread customer erase button when an author erase succeeds', async () => {
    const detail = makeDetail({
      messages: [
        makeMessage({ id: 'm1', authorName: 'Lan Nguyen', authorTail: '0001' }),
        makeMessage({ id: 'm2', seq: 2, authorName: 'Minh Tran', authorTail: '0002' }),
      ],
    });
    testState.eraseContact.mockResolvedValueOnce({ threads: 0, messages: 1 });
    const onErased = vi.fn();
    const body = domHarness.installScopedDom();
    restoreWindow = patchDomGlobals(body);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="en" timeZone="UTC" messages={catalog('en')}>
            <PersonalDataSection detail={detail} contactName="Lan Nguyen" onErased={onErased} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const ownBtn = container.querySelector('[data-testid="conversation-erase-open"]')!;
    const authorBtn = container.querySelector('[data-testid="conversation-message-erase-open"]')!;
    authorBtn.focus();
    await click(authorBtn);
    const confirmAuthor = container.querySelector('[data-slot="dialog-content"]')!.querySelectorAll('button')[1]!;
    await click(confirmAuthor);
    await flush();
    expect(onErased).not.toHaveBeenCalled();
    expect(activeEl()).toBe(ownBtn);
  });
});
