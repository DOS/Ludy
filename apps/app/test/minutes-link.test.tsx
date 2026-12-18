// SPDX-License-Identifier: AGPL-3.0-only
// The link to the published minutes for people outside the org (#4822): the recorder's panel on the meeting page (only the recorder, only with published minutes; switch off says why; "Tạo liên kết" and
// the address shown once with Copy; the list never holds a token; "Thu hồi" on live links only; the limit at ten live links) and the org switch card in the Meetings settings. Rendered on the server from
// the query cache, like the neighbours: this app's unit tests have no DOM, so a click is not simulated; the pure parts (the address, the copy) are tested in minutes-page.test.tsx.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MINUTES_LINKS_MAX, zMinutesLinkItem, zOrgMinutesLinkItem, type MeetingResults as Results, type MinutesLinkItem, type MinutesLinkItems, type OrgMinutesLinkItem, type OrgMinutesLinkList } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const rpcMock = vi.hoisted(() => ({
  switchSet: null as null | ((args: { enabled: boolean }) => Promise<{ enabled: boolean }>),
  create: null as null | ((args: { meetingId: string }) => Promise<{ linkId: string; token: string; expiresAt: string; path: string }>),
  revoke: null as null | ((args: { meetingId: string; linkId: string }) => Promise<{ linkId: string; revoked: true }>),
}));
const dialogMockState = vi.hoisted(() => ({
  deferClose: false,
  pendingComplete: null as (() => void) | null,
}));
const toastMock = vi.hoisted(() => vi.fn());

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const scoped = path.join('.') === 'meetings.minutesLink.list' && args && 'input' in args;
            const queryKey = scoped ? [...path, args.input] : path;
            return {
              queryKey,
              queryFn: () => {
                const cached = client.current.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${path.join('.')} (${JSON.stringify(args?.input ?? {})})`));
              },
            };
          };
        }
        if (prop === 'call') {
          return (input: unknown) => {
            const name = path.join('.');
            if (name === 'meetings.minutesLink.switch.set' && rpcMock.switchSet) {
              return rpcMock.switchSet(input as { enabled: boolean });
            }
            if (name === 'meetings.minutesLink.create' && rpcMock.create) {
              return rpcMock.create(input as { meetingId: string });
            }
            if (name === 'meetings.minutesLink.revoke' && rpcMock.revoke) {
              return rpcMock.revoke(input as { meetingId: string; linkId: string });
            }
            return Promise.reject(new Error(`unexpected rpc call: ${name}`));
          };
        }
        if (prop === 'key' || prop === 'queryKey') {
          return (args?: { input?: unknown }) => (args && 'input' in args ? [...path, args.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)) };
});
vi.mock('../src/lib/toast.ts', () => ({ toast: toastMock }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params, ...rest }: { children: ReactNode; to: string; params?: Record<string, string>; [k: string]: unknown }) => (
    <a href={to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '')} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createContext, createElement, isValidElement, useContext, useEffect, useRef, useState } = await import('react');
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
      onOpenChangeComplete,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      onOpenChangeComplete?: (open: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const [closing, setClosing] = useState(false);
      const finalFocusRef = useRef<unknown>(undefined);
      const defaultFocusTargetRef = useRef<unknown>(undefined);
      const mountedRef = useRef(true);
      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
          dialogMockState.pendingComplete = null;
        };
      }, []);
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
        if (!next && dialogMockState.deferClose) {
          setClosing(true);
          onOpenChange?.(false);
          dialogMockState.pendingComplete = () => {
            dialogMockState.pendingComplete = null;
            if (!mountedRef.current) return;
            setClosing(false);
            if (open === undefined) setInternalOpen(false);
            onOpenChangeComplete?.(false);
            runFinalFocus();
          };
          return;
        }
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
        if (!next) {
          onOpenChangeComplete?.(false);
          runFinalFocus();
        }
      };
      return createElement(
        DialogCtx.Provider,
        { value: { open: isOpen || closing, setOpen, finalFocusRef, defaultFocusTargetRef } },
        children,
      );
    },
    DialogTrigger: ({ render, disabled, children }: { render?: ReactNode; disabled?: boolean; children?: ReactNode }) => {
      const { setOpen, defaultFocusTargetRef } = useContext(DialogCtx);
      const captureTrigger = (e: unknown) => {
        const currentTarget = (e as { currentTarget?: unknown } | null)?.currentTarget;
        if (currentTarget) defaultFocusTargetRef.current = currentTarget;
      };
      if (isValidElement(render)) {
        const typedRender = render as React.ReactElement<{ onClick?: (e: unknown) => void; disabled?: boolean; children?: ReactNode }>;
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
      const { open, finalFocusRef } = useContext(DialogCtx);
      finalFocusRef.current = finalFocus;
      return open
        ? createElement(
            'div',
            {
              'data-slot': 'dialog-content',
              ...(variant !== undefined ? { 'data-variant': String(variant) } : {}),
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
        const typedRender = render as React.ReactElement<{ onClick?: (e: unknown) => void; children?: ReactNode }>;
        return cloneElement(typedRender, { onClick: handleClick, ...rest }, children ?? typedRender.props.children);
      }
      return createElement('button', { type: 'button', onClick: handleClick, ...rest }, children);
    },
  };
});

const { MinutesLinkPanel, MinutesLinkSwitchCard, MinutesLinkView } = await import('../src/components/minutes-link.tsx');
const { MeetingResults } = await import('../src/components/meeting-results.tsx');

const MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const OTHER_MEETING = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const listKey = (meetingId: string) => ['meetings', 'minutesLink', 'list', { meetingId }] as const;
const TOKEN = 'Zq9-_'.repeat(8) + 'Zq9'; // 43 characters
const link = (n: number, over: Partial<MinutesLinkItem> = {}): MinutesLinkItem => ({
  id: `0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f40${String(n).padStart(2, '0')}`,
  state: 'live',
  createdAt: '2026-11-20T03:00:00.000Z',
  expiresAt: '2026-12-20T03:00:00.000Z',
  revokedAt: null,
  views: 0,
  firstViewedAt: null,
  ...over,
});

function wrap(node: ReactNode, locale: 'en' | 'vi' = 'vi') {
  return (
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}
function panel(list: MinutesLinkItems | null, role: 'owner' | 'admin' | 'member' = 'member', locale: 'en' | 'vi' = 'vi') {
  client.current.clear();
  if (list) client.current.setQueryData(listKey(MEETING), list);
  client.current.setQueryData(['org', 'get'], { role });
  return renderToStaticMarkup(wrap(<MinutesLinkPanel meetingId={MEETING} slug="acme" />, locale));
}
function managerPanel(list: MinutesLinkItems | null, role: 'owner' | 'admin' | 'member' = 'admin', locale: 'en' | 'vi' = 'vi') {
  client.current.clear();
  if (list) client.current.setQueryData(listKey(MEETING), list);
  client.current.setQueryData(['org', 'get'], { role });
  return renderToStaticMarkup(wrap(<MinutesLinkPanel meetingId={MEETING} slug="acme" manager />, locale));
}
const noop = () => undefined;
const baseView = { slug: 'acme', enabled: true, items: [], canEnable: false, made: null, copy: 'idle' as const, creating: false, revokingId: null, error: null, onCreate: noop, onRevoke: noop, onCopy: noop, onDismiss: noop };

describe('MinutesLinkPanel states', () => {
  it('draws nothing until the list is read', () => {
    expect(panel(null)).toBe('');
  });

  it('with the org switch off says why and has no create button; an owner or admin is pointed at the Meetings settings, a member at them', () => {
    const member = panel({ enabled: false, items: [] }, 'member');
    expect(member).toContain('data-testid="minutes-link-off"');
    expect(member).toContain(viMessages.meetings.minutesLink.offNote);
    expect(member).toContain(viMessages.meetings.minutesLink.offMember);
    expect(member).not.toContain('data-testid="minutes-link-create"');
    expect(member).not.toContain('href=');
    for (const role of ['owner', 'admin'] as const) {
      const admin = panel({ enabled: false, items: [] }, role);
      expect(admin.replace(/&quot;/g, '"')).toContain(viMessages.meetings.minutesLink.offAdmin);
      expect(admin).toContain('href="/acme/meetings"');
      expect(admin).toContain('Mở trang Cuộc họp');
      expect(admin).not.toContain('data-testid="minutes-link-create"');
      expect(admin).not.toContain(viMessages.meetings.minutesLink.offMember);
    }
  });

  it('with the switch on offers "Tạo liên kết" and says there are no links yet', () => {
    const html = panel({ enabled: true, items: [] });
    expect(html).toContain('data-testid="minutes-link-create"');
    expect(html).toContain('Tạo liên kết');
    expect(html).toContain('data-testid="minutes-link-empty"');
    expect(html).not.toContain('data-testid="minutes-link-made"');
    expect(html).not.toContain('data-testid="minutes-link-off"');
    expect(html).toContain(viMessages.meetings.minutesLink.hint);
  });

  it('lists each link with its state, dates, views and first view, offers "Thu hồi" on live links only, and shows no token or address', () => {
    const items = [
      link(1, { views: 3, firstViewedAt: '2026-11-21T04:00:00.000Z' }),
      link(2, { state: 'expired', expiresAt: '2026-11-01T03:00:00.000Z' }),
      link(3, { state: 'revoked', revokedAt: '2026-11-22T03:00:00.000Z' }),
    ];
    const html = panel({ enabled: true, items });
    expect(html.match(/data-testid="minutes-link-item"/g)).toHaveLength(3);
    expect(html).toContain('Còn hạn');
    expect(html).toContain('Hết hạn');
    expect(html).toContain('Đã thu hồi');
    expect(html).toContain('3 lượt mở');
    expect(html).toContain('Chưa ai mở');
    expect(html).toContain('Mở lần đầu');
    // One live link, one "Thu hồi" trigger, named for the link it ends.
    expect(html.match(/aria-label="Thu hồi liên kết tạo/g)).toHaveLength(1);
    expect(html).toContain('min-h-11');
    // Nothing that could be opened: no address, no route of the page, no token.
    expect(html).not.toContain('/-/minutes');
    expect(html).not.toContain('<input');
  });

  it('cannot hold a token in the list: the contract item is strict', () => {
    expect(zMinutesLinkItem.safeParse(link(1)).success).toBe(true);
    expect(zMinutesLinkItem.safeParse({ ...link(1), token: TOKEN }).success).toBe(false);
    expect(zMinutesLinkItem.safeParse({ ...link(1), path: `/-/minutes#${TOKEN}` }).success).toBe(false);
  });

  it('at the limit of live links says so and disables "Tạo liên kết"; an expired or revoked link does not count', () => {
    const live = Array.from({ length: MINUTES_LINKS_MAX }, (_, i) => link(i + 1));
    const full = panel({ enabled: true, items: live });
    expect(full).toContain('data-testid="minutes-link-limit"');
    expect(full).toContain('Cuộc họp này đã có 10 liên kết còn hạn');
    expect(/<button[^>]*data-testid="minutes-link-create"/.test(full) && /<button[^>]*disabled=""[^>]*data-testid="minutes-link-create"|<button[^>]*data-testid="minutes-link-create"[^>]*disabled=""/.test(full)).toBe(true);
    const roomy = panel({ enabled: true, items: [...live.slice(0, 9), link(11, { state: 'revoked', revokedAt: '2026-11-22T03:00:00.000Z' })] });
    expect(roomy).not.toContain('data-testid="minutes-link-limit"');
  });

  it('speaks English too', () => {
    const html = panel({ enabled: true, items: [link(1, { views: 1 })] }, 'member', 'en');
    expect(html).toContain('Share the minutes');
    expect(html).toContain('Make a link');
    expect(html).toContain('1 view');
    expect(html).toContain('Revoke');
  });
});

describe('the manager view: an owner or admin who is not the recorder (#4947)', () => {
  const items = [link(1), link(2, { state: 'expired' }), link(3, { state: 'revoked', revokedAt: '2026-11-21T03:00:00.000Z' })];

  it('lists the links with their state and opens and offers "Thu hồi" on the live one, and has no create button, no switch note and no new-link block', () => {
    for (const role of ['owner', 'admin'] as const) {
      const html = managerPanel({ enabled: true, items }, role);
      expect(html).toContain('data-testid="minutes-link"');
      expect(html).toContain(viMessages.meetings.minutesLink.managerHint);
      expect(html).not.toContain(viMessages.meetings.minutesLink.hint);
      expect(html.match(/data-testid="minutes-link-item"/g)).toHaveLength(3);
      expect(html).toContain('Còn hạn');
      expect(html).toContain('Hết hạn');
      expect(html).toContain('Đã thu hồi');
      expect(html.match(/Thu hồi liên kết tạo/g)).toHaveLength(1);
      expect(html).not.toContain('data-testid="minutes-link-create"');
      expect(html).not.toContain('data-testid="minutes-link-off"');
      expect(html).not.toContain('data-testid="minutes-link-made"');
      expect(html).not.toContain('data-testid="minutes-link-limit"');
    }
  });

  it('still lists and lets them end a link when the org setting has since been turned off', () => {
    const html = managerPanel({ enabled: false, items });
    expect(html.match(/data-testid="minutes-link-item"/g)).toHaveLength(3);
    expect(html).not.toContain('data-testid="minutes-link-off"');
    expect(html).not.toContain('data-testid="minutes-link-create"');
  });

  it('draws nothing when the meeting has no link, nothing for a member who is not the recorder, and nothing until the list is read', () => {
    expect(managerPanel({ enabled: true, items: [] })).toBe('');
    expect(managerPanel({ enabled: true, items }, 'member')).toBe('');
    expect(managerPanel(null)).toBe('');
  });

  it('is worded for someone who cannot make a link, in English too', () => {
    const html = managerPanel({ enabled: true, items }, 'admin', 'en');
    expect(html).toContain(en.meetings.minutesLink.managerHint);
    expect(en.meetings.minutesLink.revokeConfirmManager).toContain('the recorder can still make a new link');
    expect(viMessages.meetings.minutesLink.revokeConfirmManager).not.toContain('bạn vẫn tạo được');
  });

  it('keeps the recorder\'s own panel as it was: the create button and the plain hint', () => {
    const html = panel({ enabled: true, items });
    expect(html).toContain('data-testid="minutes-link-create"');
    expect(html).toContain(viMessages.meetings.minutesLink.hint);
    expect(html).not.toContain(viMessages.meetings.minutesLink.managerHint);
  });
});

describe('MinutesLinkView with a new link', () => {
  const made = { url: `https://app.example.test/-/minutes#${TOKEN}`, expiresAt: '2026-12-20T03:00:00.000Z' };

  it('shows the full address once, the warning that it is shown only now, Copy and a live region for "Đã sao chép"', () => {
    const html = renderToStaticMarkup(wrap(<MinutesLinkView {...baseView} made={made} items={[link(1)]} />));
    expect(html).toContain('data-testid="minutes-link-made"');
    expect(html).toContain('value="https://app.example.test/-/minutes#' + TOKEN + '"');
    expect(html.split(TOKEN)).toHaveLength(2);
    expect(html).toContain(viMessages.meetings.minutesLink.madeWarn);
    expect(html).toContain('chỉ hiện một lần');
    expect(html).toContain('data-testid="minutes-link-copy"');
    expect(html).toMatch(/<label[^>]*for="minutes-link-url"/);
    expect(html).toMatch(/<p[^>]*role="status"[^>]*aria-live="polite"[^>]*data-testid="minutes-link-copy-status"[^>]*><\/p>/);
    expect(html).toContain('readOnly');
    // The list below does not repeat it: the token is in the field and nowhere else.
    const list = html.slice(html.indexOf('data-testid="minutes-link-list"'));
    expect(list).not.toContain(TOKEN);
  });

  it('says "Đã sao chép" when it worked and tells the person to copy by hand when it did not', () => {
    const copied = renderToStaticMarkup(wrap(<MinutesLinkView {...baseView} made={made} copy="copied" />));
    expect(copied).toMatch(/data-testid="minutes-link-copy-status"[^>]*>Đã sao chép</);
    const failed = renderToStaticMarkup(wrap(<MinutesLinkView {...baseView} made={made} copy="failed" />));
    expect(failed).toMatch(/data-testid="minutes-link-copy-status"[^>]*>Chưa sao chép được/);
    const idle = renderToStaticMarkup(wrap(<MinutesLinkView {...baseView} made={made} />));
    expect(idle).not.toContain('Đã sao chép');
  });

  it('is gone once dismissed: no address anywhere', () => {
    const html = renderToStaticMarkup(wrap(<MinutesLinkView {...baseView} made={null} items={[link(1)]} />));
    expect(html).not.toContain(TOKEN);
    expect(html).not.toContain('data-testid="minutes-link-made"');
    expect(html).not.toContain('data-testid="minutes-link-url"');
  });

  it('shows a refusal of the command in words', () => {
    const html = renderToStaticMarkup(wrap(<MinutesLinkView {...baseView} error={new Error('MINUTES_LINK_LIMIT')} />));
    expect(html).toContain('MINUTES_LINK_LIMIT');
  });
});

describe('the panel on the meeting page', () => {
  const publishedView = { id: 'r-pub', feature: 'manual' as const, stage: 'published' as const, summary: 'Đã chia sẻ', decisions: ['Giữ giá cũ'], tainted: false };
  const draftView = { ...publishedView, id: 'r-draft', stage: 'draft' as const };
  function results(r: Results): string {
    client.current.clear();
    client.current.setQueryData(['meetings', 'results', 'get'], r);
    client.current.setQueryData(['meetings', 'results', 'summaryStatus'], { meetingId: 'm1', enabled: false });
    client.current.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    client.current.setQueryData(listKey('m1'), { enabled: true, items: [] });
    return renderToStaticMarkup(wrap(<MeetingResults meetingId="m1" slug="acme" readers={[]} />, 'en'));
  }

  it('shows to the recorder with published minutes, and to no one else, and not before anything is published', () => {
    expect(results({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: true, draft: null, published: publishedView, items: [] })).toContain('data-testid="minutes-link"');
    expect(results({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: false, draft: null, published: publishedView, items: [] })).not.toContain('data-testid="minutes-link"');
    expect(results({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: true, draft: draftView, published: null, items: [] })).not.toContain('data-testid="minutes-link"');
    expect(results({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: true, draft: null, published: null, items: [] })).not.toContain('data-testid="minutes-link"');
  });

  it('does not mount when only action items are published without published minutes (meeting_result)', () => {
    const publishedItem: Results['items'][number] = {
      id: 'item-pub',
      status: 'suggested',
      title: 'Gửi báo giá',
      who: 'An',
      whoUserId: null,
      when: 'Thứ sáu',
      whenDate: null,
      stage: 'published',
      flags: [],
      tainted: false,
      positions: [],
      clean: false,
      transcriptSeconds: null,
      taskId: null,
      suggestion: null,
    };
    expect(results({ meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: true, draft: null, published: null, items: [publishedItem] })).not.toContain('data-testid="minutes-link"');
    expect(resultsFor('owner', [link(1)], { meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: false, draft: null, published: null, items: [publishedItem] })).not.toContain('data-testid="minutes-link"');
  });

  // #4947: an owner or admin who is not the recorder sees the links of the meeting (to end one), only when there is one, and never a create button.
  function resultsFor(role: 'owner' | 'admin' | 'member', links: MinutesLinkItem[], r: Results): string {
    client.current.clear();
    client.current.setQueryData(['meetings', 'results', 'get'], r);
    client.current.setQueryData(['meetings', 'results', 'summaryStatus'], { meetingId: 'm1', enabled: false });
    client.current.setQueryData(['org', 'get'], { role, members: [] });
    client.current.setQueryData(listKey('m1'), { enabled: true, items: links });
    return renderToStaticMarkup(wrap(<MeetingResults meetingId="m1" slug="acme" readers={[]} />, 'en'));
  }
  it('shows an owner or admin who is not the recorder the links to end, without a create button, and shows a member nothing', () => {
    const published = { meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: false, draft: null, published: publishedView, items: [] };
    for (const role of ['owner', 'admin'] as const) {
      const html = resultsFor(role, [link(1)], published);
      expect(html).toContain('data-testid="minutes-link"');
      expect(html).toContain('data-testid="minutes-link-item"');
      expect(html).not.toContain('data-testid="minutes-link-create"');
    }
    expect(resultsFor('admin', [], published)).not.toContain('data-testid="minutes-link"');
    expect(resultsFor('member', [link(1)], published)).not.toContain('data-testid="minutes-link"');
    // Nothing published yet: nothing to share, so no panel.
    expect(resultsFor('owner', [link(1)], { meetingId: 'm1', transcriptDraft: 0, transcriptUnread: 0, transcriptUnreadKey: '', isRecorder: false, draft: null, published: null, items: [] })).not.toContain('data-testid="minutes-link"');
  });
});

describe('MinutesLinkSwitchCard', () => {
  function card(enabled: boolean | null, role: string, locale: 'en' | 'vi' = 'vi') {
    client.current.clear();
    if (enabled !== null) client.current.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled });
    client.current.setQueryData(['org', 'get'], { role });
    return renderToStaticMarkup(wrap(<MinutesLinkSwitchCard />, locale));
  }

  it('is off by default in its words, and on once it is turned on', () => {
    expect(card(false, 'owner')).toContain('Đang tắt');
    expect(card(true, 'owner')).toContain('Đang bật');
    expect(card(false, 'owner', 'en')).toContain(en.meetings.minutesLinkSwitch.stateOff);
    // Nothing is drawn until the setting is read.
    expect(card(null, 'owner')).toBe('');
  });

  it('lets an owner or admin turn it on or off and tells a member only they can', () => {
    for (const role of ['owner', 'admin']) {
      expect(card(false, role)).toContain('data-testid="minutes-link-switch-toggle"');
      expect(card(false, role)).toContain('>Bật<');
      expect(card(true, role)).toContain('>Tắt<');
      expect(card(false, role)).not.toContain(viMessages.meetings.minutesLinkSwitch.adminOnly);
    }
    const member = card(false, 'member');
    expect(member).toContain(viMessages.meetings.minutesLinkSwitch.adminOnly);
    expect(member).not.toContain('minutes-link-switch-toggle');
  });

  it('explains plainly what is shared, for how long and that it can be revoked', () => {
    const html = card(false, 'owner');
    expect(html).toContain('Chia sẻ biên bản ra ngoài');
    expect(html).toContain('tóm tắt, các quyết định và việc cần làm');
    expect(html).toContain('tối đa 30 ngày');
    expect(html).toContain('thu hồi được bất cứ lúc nào');
    expect(en.meetings.minutesLinkSwitch.hint).toContain('at most {days, number} days');
  });
});

describe('org-wide live minutes links list in MinutesLinkSwitchCard (#4952)', () => {
  const orgItem = (n: number, over: Partial<OrgMinutesLinkItem> = {}): OrgMinutesLinkItem => ({
    id: `0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f50${String(n).padStart(2, '0')}`,
    meetingId: `0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f60${String(n).padStart(2, '0')}`,
    meetingTitle: 'Họp giao ban tuần',
    canOpenMeeting: true,
    createdByName: 'Chị Lan',
    createdAt: '2026-11-20T03:00:00.000Z',
    expiresAt: '2026-12-20T03:00:00.000Z',
    views: 2,
    firstViewedAt: '2026-11-21T04:00:00.000Z',
    ...over,
  });

  function switchWithOrgList(enabled: boolean, role: 'owner' | 'admin' | 'member' | 'viewer', orgList: OrgMinutesLinkList | null, locale: 'en' | 'vi' = 'vi', slug: string | null = 'acme') {
    client.current.clear();
    client.current.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled });
    client.current.setQueryData(['org', 'get'], { role });
    if (orgList) client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], orgList);
    return renderToStaticMarkup(wrap(<MinutesLinkSwitchCard {...(slug ? { slug } : {})} />, locale));
  }

  it('shows readable meetings as links, unreadable attendees-only meetings as muted private fallback with zero leakage, and 44px revoke buttons for owner and admin', () => {
    const privateMeetingId = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f6099';
    const items = [
      orgItem(1),
      orgItem(2, {
        meetingId: privateMeetingId,
        meetingTitle: null,
        canOpenMeeting: false,
        createdByName: null,
        views: null,
        firstViewedAt: null,
      }),
    ];
    for (const role of ['owner', 'admin'] as const) {
      const html = switchWithOrgList(true, role, { items }, 'vi');
      expect(html).toContain('data-testid="org-minutes-links"');
      expect(html).toContain('data-testid="org-minutes-links-list"');
      expect(html.match(/data-testid="org-minutes-link-item"/g)).toHaveLength(2);
      expect(html).toContain('Họp giao ban tuần');
      expect(html).toContain(`href="/acme/meetings/${items[0]!.meetingId}"`);
      expect(html).toContain('Tạo bởi Chị Lan');
      expect(html).toContain('2 lượt mở');
      expect(html).toContain('data-testid="org-minutes-link-private"');
      expect(html).toContain('Cuộc họp riêng tư');
      expect(html).toContain('italic');
      expect(html).not.toContain(privateMeetingId);
      expect(html).not.toContain('0 lượt mở');
      expect(html).not.toContain('Chưa ai mở');
      expect(html).toContain(`aria-label="Thu hồi liên kết của Họp giao ban tuần tạo`);
      expect(html).toContain(`aria-label="Thu hồi liên kết của Cuộc họp riêng tư tạo`);
      expect(html.match(/data-testid="org-minutes-link-revoke"/g)).toHaveLength(2);
      expect(html).toContain('min-h-11');
      expect(html).not.toContain('/-/minutes');
    }

    const enHtml = switchWithOrgList(true, 'owner', { items }, 'en');
    expect(enHtml).toContain('Live links across the organization');
    expect(enHtml).toContain('Private meeting');
    expect(enHtml).toContain('Made by Chị Lan');
    expect(enHtml).toContain('2 views');
    expect(enHtml).not.toContain('0 views');
    expect(enHtml).not.toContain('Not opened yet');
    expect(enHtml).toContain('aria-label="Revoke link for Private meeting made');

    const unreadableOnlyVi = switchWithOrgList(
      true,
      'owner',
      {
        items: [
          orgItem(3, {
            meetingId: privateMeetingId,
            meetingTitle: null,
            canOpenMeeting: false,
            createdByName: 'Chị Lan',
            views: null,
            firstViewedAt: null,
          }),
        ],
      },
      'vi',
    );
    expect(unreadableOnlyVi).not.toContain('lượt mở');
    expect(unreadableOnlyVi).not.toContain('Chưa ai mở');
    expect(unreadableOnlyVi).not.toContain('Mở lần đầu');

    const readableUnviewedVi = switchWithOrgList(
      true,
      'owner',
      { items: [orgItem(4, { views: 0, firstViewedAt: null })] },
      'vi',
    );
    expect(readableUnviewedVi).toContain('0 lượt mở');
    expect(readableUnviewedVi).toContain('Chưa ai mở');
  });

  it('shows plain title when slug is absent, keeps listing when org switch is off, and shows empty note when none are live', () => {
    const noSlug = switchWithOrgList(false, 'admin', { items: [orgItem(1)] }, 'vi', null);
    expect(noSlug).toContain('Họp giao ban tuần');
    expect(noSlug).not.toContain('<a ');

    const emptyVi = switchWithOrgList(true, 'owner', { items: [] }, 'vi');
    expect(emptyVi).toContain('data-testid="org-minutes-links-empty"');
    expect(emptyVi).toContain(viMessages.meetings.minutesLinkSwitch.orgListEmpty);

    const emptyEn = switchWithOrgList(false, 'owner', { items: [] }, 'en');
    expect(emptyEn).toContain(en.meetings.minutesLinkSwitch.orgListEmpty);
  });

  it('never renders the org-wide list for member or viewer even if cached', () => {
    for (const role of ['member', 'viewer'] as const) {
      const html = switchWithOrgList(true, role, { items: [orgItem(1)] }, 'vi');
      expect(html).not.toContain('data-testid="org-minutes-links"');
      expect(html).not.toContain('Họp giao ban tuần');
      expect(html).not.toContain('data-testid="org-minutes-link-revoke"');
    }
  });

  it('cannot carry token, path, or creator email in zOrgMinutesLinkItem', () => {
    expect(zOrgMinutesLinkItem.safeParse(orgItem(1)).success).toBe(true);
    expect(zOrgMinutesLinkItem.safeParse(orgItem(2, { meetingTitle: null, canOpenMeeting: false, views: null, firstViewedAt: null })).success).toBe(true);
    expect(zOrgMinutesLinkItem.safeParse({ ...orgItem(1), views: -1 }).success).toBe(false);
    expect(zOrgMinutesLinkItem.safeParse({ ...orgItem(1), token: TOKEN }).success).toBe(false);
    expect(zOrgMinutesLinkItem.safeParse({ ...orgItem(1), email: 'lan@example.test' }).success).toBe(false);
  });
});

describe('terminology consistency for minutes sharing hints', () => {
  it('uses consistent Vietnamese terms for transcript and audio/video recording matching English', () => {
    expect(viMessages.meetings.minutesLink.hint).toContain('bản ghi lời');
    expect(viMessages.meetings.minutesLink.hint).toContain('bản ghi âm');
    expect(viMessages.meetings.minutesLink.hint).toContain('video');
    expect(viMessages.meetings.minutesLinkSwitch.hint).toContain('bản ghi lời');
    expect(viMessages.meetings.minutesLinkSwitch.hint).toContain('bản ghi âm');
    expect(viMessages.meetings.minutesLinkSwitch.hint).toContain('video');
    expect(en.meetings.minutesLink.hint).toContain('transcript');
    expect(en.meetings.minutesLink.hint).toContain('recording');
    expect(en.meetings.minutesLinkSwitch.hint).toContain('transcript');
    expect(en.meetings.minutesLinkSwitch.hint).toContain('recording');
  });
});

describe('mounted DOM interactions for focus recovery and switch errors (#4903)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcMock.switchSet = null;
    rpcMock.create = null;
    rpcMock.revoke = null;
    dialogMockState.deferClose = false;
    dialogMockState.pendingComplete = null;
    toastMock.mockClear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mount(node: ReactNode, locale: 'en' | 'vi' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(wrap(node, locale));
    });
    return container;
  }

  async function click(el: FakeDomNode) {
    await act(async () => {
      el.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  }

  async function flush() {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 20));
    });
  }

  async function flushUnmounted() {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));
  }

  function dialogButton(container: FakeDomNode, label: string): FakeDomNode {
    const dialog = container.querySelector('[data-slot="dialog-content"]');
    const btn = dialog?.querySelectorAll('button').find((b) => b.textContent.trim() === label);
    if (!btn) throw new Error(`Dialog button "${label}" not found`);
    return btn;
  }

  it('returns focus to the create button after revoking a link in MinutesLinkPanel, and back to the trigger on cancel', async () => {
    const initial: MinutesLinkItems = { enabled: true, items: [link(1)] };
    const afterRevoke: MinutesLinkItems = { enabled: true, items: [link(1, { state: 'revoked', revokedAt: '2026-11-22T03:00:00.000Z' })] };
    client.current.clear();
    client.current.setQueryData(listKey(MEETING), initial);
    client.current.setQueryData(['org', 'get'], { role: 'member' });

    rpcMock.revoke = async ({ linkId }) => {
      client.current.setQueryData(listKey(MEETING), afterRevoke);
      return { linkId, revoked: true };
    };

    const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
    const revokeBtn = container.querySelector('[data-testid="minutes-link-revoke"]')!;
    revokeBtn.focus();
    await click(revokeBtn);

    // Canceling returns focus to the still-live revoke trigger.
    const cancelBtn = dialogButton(container, viMessages.common.cancel);
    await click(cancelBtn);
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(revokeBtn);

    // Confirming revokes the link (unmounting the revoke trigger) and moves focus to the create button.
    await click(revokeBtn);
    const confirmBtn = dialogButton(container, viMessages.meetings.minutesLink.revoke);
    confirmBtn.focus();
    await click(confirmBtn);
    await flush();
    const createBtn = container.querySelector('[data-testid="minutes-link-create"]')!;
    expect(container.querySelector('[data-testid="minutes-link-revoke"]')).toBeNull();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(createBtn);
  });

  it('returns focus to the panel heading after revoking in manager view (no create button) and after dismissing a newly created link', async () => {
    // Manager view: no create button, focus lands on #minutes-link-title heading.
    client.current.clear();
    client.current.setQueryData(listKey(MEETING), { enabled: true, items: [link(1)] });
    client.current.setQueryData(['org', 'get'], { role: 'admin' });
    rpcMock.revoke = async ({ linkId }) => {
      client.current.setQueryData(listKey(MEETING), {
        enabled: true,
        items: [link(1, { state: 'revoked', revokedAt: '2026-11-22T03:00:00.000Z' })],
      });
      return { linkId, revoked: true };
    };

    const managerContainer = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" manager />);
    const mgrRevokeBtn = managerContainer.querySelector('[data-testid="minutes-link-revoke"]')!;
    mgrRevokeBtn.focus();
    await click(mgrRevokeBtn);
    const mgrConfirm = dialogButton(managerContainer, viMessages.meetings.minutesLink.revoke);
    mgrConfirm.focus();
    await click(mgrConfirm);
    await flush();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(managerContainer.querySelector('#minutes-link-title'));
    await domHarness.teardownScopedDom();

    // Recorder dismissing the newly created link box returns focus to the create button instead of dropping to body.
    client.current.clear();
    client.current.setQueryData(listKey(MEETING), { enabled: true, items: [] });
    client.current.setQueryData(['org', 'get'], { role: 'member' });
    rpcMock.create = async () => ({
      linkId: link(2).id,
      token: TOKEN,
      expiresAt: '2026-12-20T03:00:00.000Z',
      path: `/-/minutes#${TOKEN}`,
    });
    const recorderContainer = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
    const savedLoc = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { origin: 'https://app.example.test' };
    try {
      await click(recorderContainer.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();
      const dismissBtn = recorderContainer.querySelector('[data-testid="minutes-link-dismiss"]')!;
      dismissBtn.focus();
      await click(dismissBtn);
      await flush();
      expect(recorderContainer.querySelector('[data-testid="minutes-link-made"]')).toBeNull();
      expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(recorderContainer.querySelector('[data-testid="minutes-link-create"]'));
    } finally {
      (globalThis as { location?: unknown }).location = savedLoc;
    }
  });

  it('returns focus to the org links heading after revoking a live link in MinutesLinkSwitchCard (including deferred close)', async () => {
    dialogMockState.deferClose = true;
    const item: OrgMinutesLinkItem = {
      id: link(9).id,
      meetingId: MEETING,
      meetingTitle: 'Họp giao ban tuần',
      canOpenMeeting: true,
      createdByName: 'Chị Lan',
      createdAt: '2026-11-20T03:00:00.000Z',
      expiresAt: '2026-12-20T03:00:00.000Z',
      views: 1,
      firstViewedAt: null,
    };
    client.current.clear();
    client.current.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled: true });
    client.current.setQueryData(['org', 'get'], { role: 'owner' });
    client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [item] });

    let resolveRevoke!: (v: { linkId: string; revoked: true }) => void;
    rpcMock.revoke = () => new Promise((r) => {
      resolveRevoke = r;
    });

    const container = await mount(<MinutesLinkSwitchCard slug="acme" />);
    const revokeBtn = container.querySelector('[data-testid="org-minutes-link-revoke"]')!;
    revokeBtn.focus();
    await click(revokeBtn);

    const confirmBtn = dialogButton(container, viMessages.meetings.minutesLink.revoke);
    confirmBtn.focus();
    await click(confirmBtn);

    // Dialog completes closing while mutation is still in flight (trigger button is disabled/loading).
    expect(dialogMockState.pendingComplete).toBeTypeOf('function');
    await act(async () => {
      dialogMockState.pendingComplete!();
    });
    const orgHeading = container.querySelector('[data-testid="org-minutes-links"]')!.querySelector('h3')!;
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(orgHeading);

    // Mutation settles and removes the row; focus stays cleanly on orgHeading.
    client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [] });
    await act(async () => {
      resolveRevoke({ linkId: item.id, revoked: true });
    });
    await flush();
    expect(container.querySelector('[data-testid="org-minutes-links-empty"]')).not.toBeNull();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(orgHeading);
  });

  it('hides view count and neverViewed text for an unreadable orgList row while still revoking cleanly', async () => {
    const privateMeetingId = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f6098';
    const item: OrgMinutesLinkItem = {
      id: link(10).id,
      meetingId: privateMeetingId,
      meetingTitle: null,
      canOpenMeeting: false,
      createdByName: 'Chị Lan',
      createdAt: '2026-11-20T03:00:00.000Z',
      expiresAt: '2026-12-20T03:00:00.000Z',
      views: null,
      firstViewedAt: null,
    };
    client.current.clear();
    client.current.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled: true });
    client.current.setQueryData(['org', 'get'], { role: 'owner' });
    client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [item] });

    const calls: Array<{ meetingId: string; linkId: string }> = [];
    rpcMock.revoke = async (args) => {
      calls.push(args);
      client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [] });
      return { linkId: args.linkId, revoked: true };
    };

    const container = await mount(<MinutesLinkSwitchCard slug="acme" />);
    const rowText = container.querySelector('[data-testid="org-minutes-link-item"]')?.textContent ?? '';
    expect(rowText).toContain('Cuộc họp riêng tư');
    expect(rowText).toContain('Tạo bởi Chị Lan');
    expect(rowText).not.toContain('lượt mở');
    expect(rowText).not.toContain('Chưa ai mở');
    expect(rowText).not.toContain('Mở lần đầu');

    const revokeBtn = container.querySelector('[data-testid="org-minutes-link-revoke"]')!;
    await click(revokeBtn);
    const confirmBtn = dialogButton(container, viMessages.meetings.minutesLink.revoke);
    await click(confirmBtn);
    await flush();

    expect(calls).toEqual([{ meetingId: privateMeetingId, linkId: item.id }]);
    expect(container.querySelector('[data-testid="org-minutes-links-empty"]')).not.toBeNull();
  });

  it('surfaces accessible error alerts in MinutesLinkSwitchCard when toggling fails or reading the switch fails', async () => {
    // 1. Toggle mutation failure surfaces ErrorText with role="alert".
    client.current.clear();
    client.current.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled: false });
    client.current.setQueryData(['org', 'get'], { role: 'owner' });
    client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [] });
    rpcMock.switchSet = async () => {
      throw new Error('SWITCH_SAVE_FAILED');
    };

    const container = await mount(<MinutesLinkSwitchCard slug="acme" />);
    await click(container.querySelector('[data-testid="minutes-link-switch-toggle"]')!);
    await flush();
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('SWITCH_SAVE_FAILED');
    await domHarness.teardownScopedDom();

    // 2. Read query error does not show a false "Đang tắt" state or toggle, and surfaces ErrorText.
    client.current.clear();
    client.current.setQueryData(['org', 'get'], { role: 'owner' });
    client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [] });
    const errContainer = await mount(<MinutesLinkSwitchCard slug="acme" />);
    await flush();
    expect(errContainer.querySelector('[data-testid="minutes-link-switch-state"]')).toBeNull();
    expect(errContainer.querySelector('[data-testid="minutes-link-switch-toggle"]')).toBeNull();
    const readAlert = errContainer.querySelector('[role="alert"]');
    expect(readAlert).not.toBeNull();
    expect(readAlert?.textContent).toContain('not fetched');
  });

  it('clears the one-time link banner when that link is revoked or reconciles out of the list, while keeping it if another link is revoked (#10057)', async () => {
    const savedLoc = (globalThis as { location?: unknown }).location;
    const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    (globalThis as { location?: unknown }).location = { origin: 'https://app.example.test' };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { clipboard: { writeText: async () => undefined } },
    });
    try {
      const existing = link(1);
      const created = link(2);
      client.current.clear();
      client.current.setQueryData(listKey(MEETING), { enabled: true, items: [existing] });
      client.current.setQueryData(['org', 'get'], { role: 'member' });
      rpcMock.create = async () => {
        client.current.setQueryData(listKey(MEETING), { enabled: true, items: [existing, created] });
        return {
          linkId: created.id,
          token: TOKEN,
          expiresAt: created.expiresAt,
          path: `/-/minutes#${TOKEN}`,
        };
      };
      rpcMock.revoke = async ({ linkId }) => {
        const cur = client.current.getQueryData<MinutesLinkItems>(listKey(MEETING))!;
        client.current.setQueryData(listKey(MEETING), {
          ...cur,
          items: cur.items.map((item) =>
            item.id === linkId ? { ...item, state: 'revoked' as const, revokedAt: '2026-11-22T03:00:00.000Z' } : item,
          ),
        });
        return { linkId, revoked: true };
      };

      const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
      await click(container.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-made"]')).not.toBeNull();

      // Copy the freshly created link so copy feedback is active.
      await click(container.querySelector('[data-testid="minutes-link-copy"]')!);
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-copy-status"]')?.textContent).toBe(viMessages.meetings.minutesLink.copied);

      // Revoking a different link keeps the one-time banner intact.
      const revokeButtonsBefore = container.querySelectorAll('[data-testid="minutes-link-revoke"]');
      expect(revokeButtonsBefore).toHaveLength(2);
      await click(revokeButtonsBefore[0]!);
      await click(dialogButton(container, viMessages.meetings.minutesLink.revoke));
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-made"]')).not.toBeNull();

      // Revoking the freshly created link immediately clears the one-time banner.
      const remainingRevoke = container.querySelector('[data-testid="minutes-link-revoke"]')!;
      await click(remainingRevoke);
      await click(dialogButton(container, viMessages.meetings.minutesLink.revoke));
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-made"]')).toBeNull();

      // Creating another link and reconciling list.data without it (e.g. removed externally) clears the banner too.
      const createdAgain = link(3);
      rpcMock.create = async () => {
        client.current.setQueryData(listKey(MEETING), { enabled: true, items: [createdAgain] });
        return {
          linkId: createdAgain.id,
          token: TOKEN,
          expiresAt: createdAgain.expiresAt,
          path: `/-/minutes#${TOKEN}`,
        };
      };
      await click(container.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-made"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="minutes-link-copy-status"]')?.textContent).toBe('');

      await act(async () => {
        client.current.setQueryData(listKey(MEETING), { enabled: true, items: [] });
      });
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-made"]')).toBeNull();
    } finally {
      (globalThis as { location?: unknown }).location = savedLoc;
      if (savedNav) {
        Object.defineProperty(globalThis, 'navigator', savedNav);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it('clears the one-time link banner when org sharing is turned off (#10057)', async () => {
    const savedLoc = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { origin: 'https://app.example.test' };
    try {
      const created = link(4);
      client.current.clear();
      client.current.setQueryData(listKey(MEETING), { enabled: true, items: [] });
      client.current.setQueryData(['org', 'get'], { role: 'member' });
      rpcMock.create = async () => {
        client.current.setQueryData(listKey(MEETING), { enabled: true, items: [created] });
        return {
          linkId: created.id,
          token: TOKEN,
          expiresAt: created.expiresAt,
          path: `/-/minutes#${TOKEN}`,
        };
      };

      const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
      await click(container.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-made"]')).not.toBeNull();

      await act(async () => {
        client.current.setQueryData(listKey(MEETING), { enabled: false, items: [created] });
      });
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-made"]')).toBeNull();
      expect(container.querySelector('[data-testid="minutes-link-off"]')).not.toBeNull();
    } finally {
      (globalThis as { location?: unknown }).location = savedLoc;
    }
  });

  it('blocks rapid double-click on Create, disables revoke while creating, and unlocks after an error (#10057)', async () => {
    const savedLoc = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { origin: 'https://app.example.test' };
    try {
      client.current.clear();
      client.current.setQueryData(listKey(MEETING), { enabled: true, items: [link(1)] });
      client.current.setQueryData(['org', 'get'], { role: 'member' });

      let createCalls = 0;
      let rejectFirst!: (err: Error) => void;
      rpcMock.create = () => {
        createCalls += 1;
        if (createCalls === 1) {
          return new Promise((_res, rej) => {
            rejectFirst = rej;
          });
        }
        return Promise.resolve({
          linkId: link(2).id,
          token: TOKEN,
          expiresAt: link(2).expiresAt,
          path: `/-/minutes#${TOKEN}`,
        });
      };
      let revokeCalls = 0;
      rpcMock.revoke = async ({ linkId }) => {
        revokeCalls += 1;
        return { linkId, revoked: true };
      };

      const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
      const createBtn = container.querySelector('[data-testid="minutes-link-create"]')!;

      // Two synchronous clicks in the same tick before React re-renders fire only one create RPC.
      await act(async () => {
        createBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        createBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(createCalls).toBe(1);

      // While creating, revoke triggers are disabled and cannot open the confirm dialog.
      const revokeBtn = container.querySelector('[data-testid="minutes-link-revoke"]')!;
      expect(revokeBtn.disabled).toBe(true);
      await click(revokeBtn);
      expect(container.querySelector('[data-slot="dialog-content"]')).toBeNull();
      expect(revokeCalls).toBe(0);

      // Rejecting releases the in-flight guard so the user can retry.
      await act(async () => {
        rejectFirst(new Error('CREATE_FAILED'));
      });
      await flush();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('CREATE_FAILED');

      await click(container.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();
      expect(createCalls).toBe(2);
      expect(container.querySelector('[data-testid="minutes-link-made"]')).not.toBeNull();
    } finally {
      (globalThis as { location?: unknown }).location = savedLoc;
    }
  });

  it('blocks overlapping revokes in MinutesLinkPanel and blocks rapid org-toggle / overlapping mutations in MinutesLinkSwitchCard (#10057)', async () => {
    // 1. MinutesLinkPanel: while one revoke is pending, other revoke buttons are disabled; error unlocks retry.
    client.current.clear();
    client.current.setQueryData(listKey(MEETING), { enabled: true, items: [link(1), link(2)] });
    client.current.setQueryData(['org', 'get'], { role: 'member' });

    let panelRevokeCalls = 0;
    let rejectPanelRevoke!: (err: Error) => void;
    rpcMock.revoke = ({ linkId }) => {
      panelRevokeCalls += 1;
      if (panelRevokeCalls === 1) {
        return new Promise((_res, rej) => {
          rejectPanelRevoke = rej;
        });
      }
      return Promise.resolve({ linkId, revoked: true });
    };

    const panelContainer = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
    const panelRevokeBtns = panelContainer.querySelectorAll('[data-testid="minutes-link-revoke"]');
    expect(panelRevokeBtns).toHaveLength(2);
    await click(panelRevokeBtns[0]!);
    await click(dialogButton(panelContainer, viMessages.meetings.minutesLink.revoke));
    expect(panelRevokeCalls).toBe(1);

    const panelRevokeBtnsWhilePending = panelContainer.querySelectorAll('[data-testid="minutes-link-revoke"]');
    expect(panelRevokeBtnsWhilePending[0]?.disabled).toBe(true);
    expect(panelRevokeBtnsWhilePending[1]?.disabled).toBe(true);
    await click(panelRevokeBtnsWhilePending[1]!);
    expect(panelContainer.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(panelRevokeCalls).toBe(1);

    await act(async () => {
      rejectPanelRevoke(new Error('REVOKE_FAILED'));
    });
    await flush();
    await click(panelContainer.querySelectorAll('[data-testid="minutes-link-revoke"]')[0]!);
    await click(dialogButton(panelContainer, viMessages.meetings.minutesLink.revoke));
    await flush();
    expect(panelRevokeCalls).toBe(2);
    await domHarness.teardownScopedDom();

    // 2. MinutesLinkSwitchCard: rapid double-click on toggle fires once, disables revoke while flipping, and disables toggle while revoking.
    const itemA: OrgMinutesLinkItem = {
      id: link(5).id,
      meetingId: MEETING,
      meetingTitle: 'Họp tuần 1',
      canOpenMeeting: true,
      createdByName: 'Chị Lan',
      createdAt: '2026-11-20T03:00:00.000Z',
      expiresAt: '2026-12-20T03:00:00.000Z',
      views: 1,
      firstViewedAt: null,
    };
    const itemB: OrgMinutesLinkItem = {
      ...itemA,
      id: link(6).id,
      meetingId: OTHER_MEETING,
      meetingTitle: 'Họp tuần 2',
    };
    client.current.clear();
    client.current.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled: true });
    client.current.setQueryData(['org', 'get'], { role: 'owner' });
    client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [itemA, itemB] });

    let flipCalls = 0;
    let rejectFlip!: (err: Error) => void;
    rpcMock.switchSet = ({ enabled }) => {
      flipCalls += 1;
      if (flipCalls === 1) {
        return new Promise((_res, rej) => {
          rejectFlip = rej;
        });
      }
      return Promise.resolve({ enabled });
    };
    let orgRevokeCalls = 0;
    let resolveOrgRevoke!: (v: { linkId: string; revoked: true }) => void;
    rpcMock.revoke = () => {
      orgRevokeCalls += 1;
      return new Promise((res) => {
        resolveOrgRevoke = res;
      });
    };

    const cardContainer = await mount(<MinutesLinkSwitchCard slug="acme" />);
    const toggleBtn = cardContainer.querySelector('[data-testid="minutes-link-switch-toggle"]')!;

    await act(async () => {
      toggleBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      toggleBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(flipCalls).toBe(1);

    // While flip is pending, org revoke buttons are disabled.
    const orgRevokeBtnsDuringFlip = cardContainer.querySelectorAll('[data-testid="org-minutes-link-revoke"]');
    expect(orgRevokeBtnsDuringFlip[0]?.disabled).toBe(true);
    expect(orgRevokeBtnsDuringFlip[1]?.disabled).toBe(true);

    // Rejecting flip releases the lock so retry works.
    await act(async () => {
      rejectFlip(new Error('FLIP_FAILED'));
    });
    await flush();
    await click(cardContainer.querySelector('[data-testid="minutes-link-switch-toggle"]')!);
    await flush();
    expect(flipCalls).toBe(2);

    // While org revoke is pending, toggle and all org revoke buttons are disabled.
    const orgRevokeBtns = cardContainer.querySelectorAll('[data-testid="org-minutes-link-revoke"]');
    await click(orgRevokeBtns[0]!);
    await click(dialogButton(cardContainer, viMessages.meetings.minutesLink.revoke));
    expect(orgRevokeCalls).toBe(1);
    expect(cardContainer.querySelector('[data-testid="minutes-link-switch-toggle"]')?.disabled).toBe(true);
    expect(cardContainer.querySelectorAll('[data-testid="org-minutes-link-revoke"]')[1]?.disabled).toBe(true);
    await click(cardContainer.querySelector('[data-testid="minutes-link-switch-toggle"]')!);
    expect(flipCalls).toBe(2);

    await act(async () => {
      resolveOrgRevoke({ linkId: itemA.id, revoked: true });
    });
    await flush();
  });

  it('ignores stale copyText resolutions after dismiss, new link creation, or unmount, and suppresses toast after unmount (#10057)', async () => {
    const savedLoc = (globalThis as { location?: unknown }).location;
    const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    (globalThis as { location?: unknown }).location = { origin: 'https://app.example.test' };

    const copyResolvers: Array<() => void> = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        clipboard: {
          writeText: () =>
            new Promise<void>((res) => {
              copyResolvers.push(res);
            }),
        },
      },
    });

    try {
      let nextNum = 1;
      client.current.clear();
      client.current.setQueryData(listKey(MEETING), { enabled: true, items: [] });
      client.current.setQueryData(['org', 'get'], { role: 'member' });
      rpcMock.create = async () => {
        const created = link(nextNum);
        const uniqueToken = `${TOKEN.slice(0, -1)}${nextNum}`;
        nextNum += 1;
        return {
          linkId: created.id,
          token: uniqueToken,
          expiresAt: created.expiresAt,
          path: `/-/minutes#${uniqueToken}`,
        };
      };

      // 1. Dismiss mid-copy: stale copy resolution must not mark a subsequent banner copied.
      const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
      await click(container.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();
      await click(container.querySelector('[data-testid="minutes-link-copy"]')!);
      expect(copyResolvers).toHaveLength(1);
      await click(container.querySelector('[data-testid="minutes-link-dismiss"]')!);
      await act(async () => {
        copyResolvers[0]!();
      });
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-made"]')).toBeNull();

      // 2. Create a new link mid-copy: stale copy resolution from the prior link must not mark the new link copied.
      await click(container.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-copy-status"]')?.textContent).toBe('');
      await click(container.querySelector('[data-testid="minutes-link-copy"]')!);
      expect(copyResolvers).toHaveLength(2);
      await click(container.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();
      await act(async () => {
        copyResolvers[1]!();
      });
      await flush();
      expect(container.querySelector('[data-testid="minutes-link-copy-status"]')?.textContent).toBe('');

      // 3. Unmount mid-copy and mid-revoke in MinutesLinkPanel: no crash and no toast after unmount.
      await click(container.querySelector('[data-testid="minutes-link-copy"]')!);
      expect(copyResolvers).toHaveLength(3);
      await domHarness.teardownScopedDom();
      copyResolvers[2]!();
      await flushUnmounted();

      client.current.clear();
      client.current.setQueryData(listKey(MEETING), { enabled: true, items: [link(7)] });
      client.current.setQueryData(['org', 'get'], { role: 'member' });
      let resolvePanelRevoke!: (v: { linkId: string; revoked: true }) => void;
      rpcMock.revoke = () =>
        new Promise((res) => {
          resolvePanelRevoke = res;
        });
      const unmountPanel = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
      await click(unmountPanel.querySelector('[data-testid="minutes-link-revoke"]')!);
      await click(dialogButton(unmountPanel, viMessages.meetings.minutesLink.revoke));
      await domHarness.teardownScopedDom();
      toastMock.mockClear();
      resolvePanelRevoke({ linkId: link(7).id, revoked: true });
      await flushUnmounted();
      expect(toastMock).not.toHaveBeenCalled();

      // 4. Unmount mid-flip and mid-revoke in MinutesLinkSwitchCard: suppresses toast after unmount.
      client.current.clear();
      client.current.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled: false });
      client.current.setQueryData(['org', 'get'], { role: 'owner' });
      client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [] });
      let resolveFlip!: (v: { enabled: boolean }) => void;
      rpcMock.switchSet = () =>
        new Promise((res) => {
          resolveFlip = res;
        });
      const unmountCard = await mount(<MinutesLinkSwitchCard slug="acme" />);
      await click(unmountCard.querySelector('[data-testid="minutes-link-switch-toggle"]')!);
      await domHarness.teardownScopedDom();
      toastMock.mockClear();
      resolveFlip({ enabled: true });
      await flushUnmounted();
      expect(toastMock).not.toHaveBeenCalled();

      const orgLinkItem: OrgMinutesLinkItem = {
        id: link(10).id,
        meetingId: MEETING,
        meetingTitle: 'Họp tuần',
        canOpenMeeting: true,
        createdByName: 'Chị Lan',
        createdAt: '2026-11-20T03:00:00.000Z',
        expiresAt: '2026-12-20T03:00:00.000Z',
        views: 0,
        firstViewedAt: null,
      };
      client.current.clear();
      client.current.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled: true });
      client.current.setQueryData(['org', 'get'], { role: 'owner' });
      client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [orgLinkItem] });
      let resolveCardRevoke!: (v: { linkId: string; revoked: true }) => void;
      rpcMock.revoke = () =>
        new Promise((res) => {
          resolveCardRevoke = res;
        });
      const unmountCardRevoke = await mount(<MinutesLinkSwitchCard slug="acme" />);
      await click(unmountCardRevoke.querySelector('[data-testid="org-minutes-link-revoke"]')!);
      await click(dialogButton(unmountCardRevoke, viMessages.meetings.minutesLink.revoke));
      await domHarness.teardownScopedDom();
      toastMock.mockClear();
      resolveCardRevoke({ linkId: orgLinkItem.id, revoked: true });
      await flushUnmounted();
      expect(toastMock).not.toHaveBeenCalled();
    } finally {
      (globalThis as { location?: unknown }).location = savedLoc;
      if (savedNav) {
        Object.defineProperty(globalThis, 'navigator', savedNav);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it('invalidates only the active meetingId list query key plus orgList on create and revoke (#10057)', async () => {
    const savedLoc = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { origin: 'https://app.example.test' };
    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    try {
      const targetLink = link(8);
      client.current.clear();
      client.current.setQueryData(listKey(MEETING), { enabled: true, items: [] });
      client.current.setQueryData(listKey(OTHER_MEETING), { enabled: true, items: [link(9)] });
      client.current.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: [] });
      client.current.setQueryData(['org', 'get'], { role: 'member' });

      rpcMock.create = async () => {
        client.current.setQueryData(listKey(MEETING), { enabled: true, items: [targetLink] });
        return {
          linkId: targetLink.id,
          token: TOKEN,
          expiresAt: targetLink.expiresAt,
          path: `/-/minutes#${TOKEN}`,
        };
      };
      rpcMock.revoke = async ({ linkId }) => {
        client.current.setQueryData(listKey(MEETING), {
          enabled: true,
          items: [{ ...targetLink, state: 'revoked', revokedAt: '2026-11-22T03:00:00.000Z' }],
        });
        return { linkId, revoked: true };
      };

      const container = await mount(<MinutesLinkPanel meetingId={MEETING} slug="acme" />);
      invalidateSpy.mockClear();

      await click(container.querySelector('[data-testid="minutes-link-create"]')!);
      await flush();

      const createKeys = invalidateSpy.mock.calls.map(([filters]) => filters?.queryKey);
      expect(createKeys).toContainEqual(['meetings', 'minutesLink', 'list', { meetingId: MEETING }]);
      expect(createKeys).toContainEqual(['meetings', 'minutesLink', 'orgList']);
      expect(createKeys).not.toContainEqual(['meetings', 'minutesLink', 'list']);
      expect(client.current.getQueryState(listKey(OTHER_MEETING))?.isInvalidated).toBe(false);

      invalidateSpy.mockClear();
      await click(container.querySelector('[data-testid="minutes-link-revoke"]')!);
      await click(dialogButton(container, viMessages.meetings.minutesLink.revoke));
      await flush();

      const revokeKeys = invalidateSpy.mock.calls.map(([filters]) => filters?.queryKey);
      expect(revokeKeys).toContainEqual(['meetings', 'minutesLink', 'list', { meetingId: MEETING }]);
      expect(revokeKeys).toContainEqual(['meetings', 'minutesLink', 'orgList']);
      expect(revokeKeys).not.toContainEqual(['meetings', 'minutesLink', 'list']);
      expect(client.current.getQueryState(listKey(OTHER_MEETING))?.isInvalidated).toBe(false);
    } finally {
      invalidateSpy.mockRestore();
      (globalThis as { location?: unknown }).location = savedLoc;
    }
  });
});
