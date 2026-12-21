// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for Cross-Meeting Brief, Digest, Chat Recap,
// Quick-Share & Next-Meeting Workbench (#9860).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  briefLines,
  factsKeyOf,
  type ActionItemView,
  type AgendaEvent,
  type BriefAnswer,
  type BriefFacts,
  type ChatRecapStatus,
  type DigestFacts,
  type MeetingResults,
  type NextMeetingStatus,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  briefFactDomId,
  briefLineFilterBucket,
  countBriefSections,
  countDigestSummary,
  countSelectedAgendaItems,
  execCopyFallback,
  filterDigestMeetings,
  formatFilteredDigestPlainText,
  getQuickShareReadiness,
  isBriefSectionVisible,
  sanitizeBriefFactScope,
  selectNextMeetingAgendaItems,
} from '../src/lib/meeting-recap-digest-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_LAN = '22222222-2222-4222-8222-222222222222';
const USER_NAM = '33333333-3333-4333-8333-333333333333';
const PREV_MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const PARTY_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e';
const DEAL_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5f';

const ORG_MEMBERS = [
  { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' },
  { userId: USER_NAM, displayName: null, email: 'nam@example.com' },
] as const;

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  briefWriteResponse: null as BriefAnswer | null,
  agendaLinkError: null as Error | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  state.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: () => {
              state.rpcCalls.push({ route: path.join('.'), input: opts?.input });
              return new Promise(() => undefined);
            },
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const route = path.join('.');
            state.rpcCalls.push({ route, input });
            if (route === 'meetings.brief.write' && state.briefWriteResponse !== null) {
              return state.briefWriteResponse;
            }
            if (route === 'meetings.agenda.link' && state.agendaLinkError !== null) {
              throw state.agendaLinkError;
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'], aiEnabled: true }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''),
          'data-params': JSON.stringify(params ?? {}),
          'data-search': JSON.stringify(search ?? {}),
          ...rest,
        },
        children,
      ),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      createElement('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({
      children,
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      [k: string]: unknown;
    }) => h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('header', { className }, children),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('h2', { className }, children),
    SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('p', { className }, children),
    SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('div', { className }, children),
    SheetFooter: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('footer', { className }, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onChange?: ((next: string) => void) | undefined }>({ value: '' });
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
      className,
    }: {
      value?: string;
      onValueChange?: (next: string) => void;
      children?: ReactNode;
      className?: string;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value: value ?? '', onChange: onValueChange } },
        h('div', { 'data-slot': 'tabs', className }, children),
      ),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value ? h('div', { role: 'tabpanel', ...rest }, children) : null;
    },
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
    DialogTrigger: ({
      render,
      children,
    }: {
      render?: ReactNode;
      children?: ReactNode;
    }) => {
      const ctx = useContext(DialogCtx);
      if (isValidElement(render)) {
        return cloneElement(
          render as React.ReactElement<{ onClick?: () => void }>,
          { onClick: () => ctx.setOpen(!ctx.open) },
          children,
        );
      }
      return h('button', { type: 'button', onClick: () => ctx.setOpen(!ctx.open) }, children);
    },
    DialogContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(DialogCtx);
      return ctx.open ? h('div', { role: 'dialog', ...rest }, children) : null;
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

const { BriefBody, BriefResult } = await import('../src/components/meeting-brief.tsx');
const { MeetingDigest } = await import('../src/components/meeting-digest.tsx');
const { ChatRecapBody, MeetingChatRecap } = await import('../src/components/meeting-chat-recap.tsx');
const { MeetingQuickShareSheet } = await import('../src/components/meeting-quick-share.tsx');
const { MeetingNextMeeting } = await import('../src/components/meeting-next.tsx');
const { AgendaAttach, TodayAgenda } = await import('../src/components/meeting-agenda.tsx');

const makeOpenItem = (over: Partial<SeriesOpenItem> = {}): SeriesOpenItem => ({
  id: 'i1',
  title: 'Gửi báo giá cập nhật',
  who: 'Lan',
  whoUserId: USER_LAN,
  assigneeSeat: null,
  when: 'thứ sáu',
  whenDate: '2026-12-19',
  assigned: true,
  taskStatus: 'in_progress',
  due: '2026-12-20T00:00:00.000Z',
  ...over,
});

const makeBrief = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  previous: { meetingId: PREV_MEETING_ID, title: 'Giao ban tuần trước', startedAt: '2026-12-11T02:00:00.000Z' },
  decisions: ['Chốt giá gói kế toán 15.000.000 đồng'],
  items: [makeOpenItem()],
  customer: { partyId: PARTY_ID, name: 'Công ty Á Châu' },
  deals: [{ id: DEAL_ID, title: 'Gói kế toán năm', stage: 'Báo giá', amount: '15000000', expectedClose: '2026-12-31' }],
  supplier: null,
  receivable: null,
  sign: null,
  empty: false,
  ...over,
});

const EMPTY_BRIEF: BriefFacts = {
  previous: null,
  decisions: [],
  items: [],
  customer: null,
  deals: [],
  supplier: null,
  receivable: null,
  sign: null,
  empty: true,
};

const makeDigest = (over: Partial<DigestFacts> = {}): DigestFacts => ({
  days: 7,
  meetings: [
    {
      meetingId: 'm-1',
      title: 'Họp giao ban tuần',
      startedAt: '2026-12-15T02:00:00.000Z',
      decisions: ['Chốt lịch phát hành tháng 1'],
      items: [makeOpenItem({ id: 'i1', title: 'Gửi báo giá Á Châu', whoUserId: USER_LAN, who: 'Lan' })],
    },
    {
      meetingId: 'm-2',
      title: 'Họp chốt hợp đồng',
      startedAt: '2026-12-16T03:00:00.000Z',
      decisions: ['Thống nhất điều khoản thanh toán'],
      items: [
        makeOpenItem({
          id: 'i2',
          title: 'Kiểm tra công nợ cuối quý',
          who: 'Nam',
          whoUserId: USER_NAM,
          assigned: false,
          taskStatus: null,
          due: null,
          whenDate: null,
        }),
      ],
    },
  ],
  cut: false,
  empty: false,
  ...over,
});

const makeEvent = (over: Partial<AgendaEvent> = {}): AgendaEvent => ({
  id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11',
  title: 'Họp với khách Á Châu',
  startsAt: '2026-12-18T02:00:00.000Z',
  endsAt: '2026-12-18T03:00:00.000Z',
  timeZone: 'Asia/Ho_Chi_Minh',
  joinUrl: 'https://meet.google.com/abc-defg-hij',
  invitees: 3,
  meetingId: null,
  ...over,
});

const makeActionItemView = (over: Partial<ActionItemView> = {}): ActionItemView => ({
  id: 'item-1',
  stage: 'published',
  status: 'accepted',
  title: 'Gửi báo giá bản mới',
  who: 'Lan',
  whoUserId: USER_LAN,
  when: 'Thứ Sáu',
  whenDate: '2026-12-18',
  transcriptSeconds: 120,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: true,
  suggestion: null,
  ...over,
});

const makeResults = (over: Partial<MeetingResults> = {}): MeetingResults => ({
  meetingId: 'm-qs-1',
  isRecorder: true,
  published: {
    id: 'res-pub',
    feature: 'manual',
    stage: 'published',
    summary: 'Đã chốt kế hoạch Q1.',
    decisions: ['Chốt ngân sách pilot', 'Xác nhận ngày bàn giao'],
    tainted: false,
    updatedAt: '2026-12-18T03:00:00.000Z',
  },
  draft: null,
  items: [makeActionItemView()],
  transcriptDraft: 0,
  transcriptUnread: 0,
  transcriptUnreadKey: '',
  ...over,
});

const makeNextStatus = (over: Partial<NextMeetingStatus> = {}): NextMeetingStatus => ({
  meetingId: 'm-next-1',
  candidates: [{ day: '2026-12-22', itemTitle: 'Họp rà soát tiến độ', added: false }],
  suggestions: [],
  startMinute: 540,
  lengthMinutes: 60,
  title: 'Họp tiếp: Giao ban tuần',
  agenda: ['Chốt báo giá', 'Gửi hợp đồng', 'Xác nhận lịch triển khai'],
  ...over,
});

const makeChatRecapStatus = (over: Partial<ChatRecapStatus> = {}): ChatRecapStatus => ({
  meetingId: 'm-chat-1',
  ready: true,
  notReadyReason: null,
  available: false,
  reason: 'off',
  lines: ['• Chốt báo giá', '• Gửi hợp đồng (Chị Lan)'],
  shortLines: ['• Chốt báo giá'],
  total: 2,
  estimate: null,
  ...over,
});

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (input.type === '') input.type = 'search';
  setter?.call(input, value);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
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
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('meeting-recap-digest-workbench pure helpers (#9860)', () => {
  it('computes brief section counts, visibility buckets, and safe DOM ids', () => {
    expect(sanitizeBriefFactScope('m:abc/123')).toBe('m-abc-123');
    expect(sanitizeBriefFactScope('   ')).toBe('brief');
    expect(briefFactDomId('m-123', 4)).toBe('brief-fact-m-123-4');

    expect(briefLineFilterBucket('decision')).toBe('decisions');
    expect(briefLineFilterBucket('item')).toBe('items');
    expect(briefLineFilterBucket('deal')).toBe('commercial');
    expect(briefLineFilterBucket('supplier_payable')).toBe('commercial');
    expect(briefLineFilterBucket('customer_invoice')).toBe('commercial');
    expect(briefLineFilterBucket('sign_obligation')).toBe('commercial');

    expect(isBriefSectionVisible('decisions', 'all')).toBe(true);
    expect(isBriefSectionVisible('decisions', 'decisions')).toBe(true);
    expect(isBriefSectionVisible('items', 'decisions')).toBe(false);
    expect(isBriefSectionVisible('supplier', 'commercial')).toBe(true);
    expect(isBriefSectionVisible('sign', 'commercial')).toBe(true);
    expect(isBriefSectionVisible('decisions', 'commercial')).toBe(false);

    const brief = makeBrief();
    const counts = countBriefSections(brief);
    expect(counts).toEqual({
      all: 3,
      decisions: 1,
      items: 1,
      commercial: 1,
      sectionCount: 3,
      triageGroupCount: 3,
    });
  });

  it('filters weekly digest by kind and Vietnamese diacritic-insensitive query while preserving original [n] numbering', () => {
    const digest = makeDigest();
    expect(countDigestSummary(digest)).toEqual({
      meetings: 2,
      decisions: 2,
      open: 2,
      total: 4,
    });

    // Only open items -> keeps [2] and [4], never renumbers to [1] and [2].
    const openOnly = filterDigestMeetings(digest, { kind: 'open', members: ORG_MEMBERS });
    expect(openOnly.totalFacts).toBe(4);
    expect(openOnly.visibleFacts).toBe(2);
    expect(openOnly.meetings).toHaveLength(2);
    expect(openOnly.meetings[0]?.decisions).toEqual([]);
    expect(openOnly.meetings[0]?.items.map((x) => x.n)).toEqual([2]);
    expect(openOnly.meetings[1]?.items.map((x) => x.n)).toEqual([4]);

    // Vietnamese diacritic-insensitive search by owner ("chi lan" -> "Chị Lan").
    const byOwner = filterDigestMeetings(digest, { kind: 'all', query: 'chi lan', members: ORG_MEMBERS });
    expect(byOwner.visibleFacts).toBe(1);
    expect(byOwner.meetings).toHaveLength(1);
    expect(byOwner.meetings[0]?.items[0]?.n).toBe(2);

    // Search by decision text without diacritics ("dieu khoan").
    const byDecision = filterDigestMeetings(digest, { kind: 'all', query: 'dieu khoan', members: ORG_MEMBERS });
    expect(byDecision.visibleFacts).toBe(1);
    expect(byDecision.meetings[0]?.decisions).toEqual([{ n: 3, text: 'Thống nhất điều khoản thanh toán' }]);

    // Plain-text filtered export preserves original [n] numbering and has no UUIDs or em dashes.
    const viText = formatFilteredDigestPlainText(7, openOnly.meetings, { locale: 'vi', members: ORG_MEMBERS });
    expect(viText).toContain('Tuần này trong các cuộc họp của bạn (7 ngày gần đây, đã lọc)');
    expect(viText).toContain('- [2] Còn dở: Gửi báo giá Á Châu (Chị Lan | Đang làm | Hạn: 20/12/2026)');
    expect(viText).toContain('- [4] Còn dở: Kiểm tra công nợ cuối quý (nam@example.com | Chưa giao)');
    expect(viText).not.toContain(USER_LAN);
    expect(viText).not.toContain('\u2014');

    const enText = formatFilteredDigestPlainText(7, byDecision.meetings, { locale: 'en', members: ORG_MEMBERS });
    expect(enText).toContain('This week in your meetings (Last 7 days, filtered)');
    expect(enText).toContain('- [3] Decided: Thống nhất điều khoản thanh toán');
    expect(enText).not.toContain('\u2014');
    expect(formatFilteredDigestPlainText(7, [])).toBe('');
  });

  it('selects checked next-meeting agenda items and computes readiness & execCopyFallback cleanly', () => {
    const agenda = ['Task A', 'Task B', 'Task C'];
    expect(selectNextMeetingAgendaItems(agenda, new Set())).toEqual(agenda);
    expect(selectNextMeetingAgendaItems(agenda, new Set([1]))).toEqual(['Task A', 'Task C']);
    expect(countSelectedAgendaItems(3, new Set([1, 99]))).toEqual({ selected: 2, total: 3, allSelected: false });
    expect(countSelectedAgendaItems(3, new Set())).toEqual({ selected: 3, total: 3, allSelected: true });

    const pubReadiness = getQuickShareReadiness(makeResults());
    expect(pubReadiness).toEqual({ stage: 'published', decisionCount: 2, itemCount: 1, hasSummary: true });

    const draftReadiness = getQuickShareReadiness(
      makeResults({
        published: null,
        draft: {
          id: 'res-draft',
          feature: 'manual',
          stage: 'draft',
          summary: '',
          decisions: ['Chốt giá', '   '],
          tainted: false,
          updatedAt: '2026-12-18T03:00:00.000Z',
        },
        items: [makeActionItemView({ stage: 'draft' })],
      }),
    );
    expect(draftReadiness).toEqual({ stage: 'draft', decisionCount: 1, itemCount: 1, hasSummary: false });

    // Empty text returns false without touching document.
    expect(execCopyFallback('')).toBe(false);
  });

  it('hardens calendar validation, prototype-safe status lookup, mixed-case UUIDs, numeric bounds, and digest sanitization (#10633)', () => {
    // 1. Numeric bounds in briefFactDomId and countSelectedAgendaItems.
    expect(briefFactDomId('m-123', Number.NaN)).toBe('brief-fact-m-123-0');
    expect(briefFactDomId('m-123', -1)).toBe('brief-fact-m-123-0');
    expect(briefFactDomId('m-123', Number.POSITIVE_INFINITY)).toBe('brief-fact-m-123-0');
    expect(briefFactDomId('m-123', 1.5)).toBe('brief-fact-m-123-1');
    expect(briefFactDomId('m-123', -0)).toBe('brief-fact-m-123-0');

    expect(countSelectedAgendaItems(Number.NaN, new Set([0]))).toEqual({
      selected: 0,
      total: 0,
      allSelected: false,
    });
    expect(countSelectedAgendaItems(-2, new Set())).toEqual({
      selected: 0,
      total: 0,
      allSelected: false,
    });
    expect(countSelectedAgendaItems(Number.POSITIVE_INFINITY, new Set([0]))).toEqual({
      selected: 0,
      total: 0,
      allSelected: false,
    });
    expect(countSelectedAgendaItems(3.9, new Set([-1, 1.5, Number.NaN, 99, 1]))).toEqual({
      selected: 2,
      total: 3,
      allSelected: false,
    });

    // 2. Impossible Gregorian dates, prototype-key taskStatus, lone surrogates, bidi, line separators,
    // whitespace-only inner lines, mixed-case UUIDs, nullish member entries, blank decisions/titles, and days guard.
    const mixedUuid = 'AaBbCcDd-1111-4222-8333-444455556666';
    const membersWithNullish = [
      null as unknown as (typeof ORG_MEMBERS)[number],
      undefined as unknown as (typeof ORG_MEMBERS)[number],
      {
        userId: `  ${mixedUuid.toLowerCase()}  `,
        displayName: '  Chị\u202E Hoa\uD800\u2028  ',
        email: 'hoa@example.com',
      },
      {
        userId: USER_NAM.toUpperCase(),
        displayName: '   \u200B  ',
        email: '  nam\u202E@example.com\uDC00 ',
      },
    ];

    const impossibleDateItem = makeOpenItem({
      id: 'i-impossible',
      title: 'Gửi\uD800 báo giá\n   \n  cho khách\u202E 🎉  ',
      who: 'Fallback',
      whoUserId: `  ${mixedUuid.toUpperCase()} `,
      assigned: true,
      taskStatus: 'toString' as unknown as SeriesOpenItem['taskStatus'],
      due: null,
      whenDate: '2026-02-31',
    });

    const secondImpossibleDateItem = makeOpenItem({
      id: 'i-month-13',
      title: 'Kiểm tra hợp đồng',
      who: 'Fallback Nam',
      whoUserId: USER_NAM.toLowerCase(),
      assigned: true,
      taskStatus: 'constructor' as unknown as SeriesOpenItem['taskStatus'],
      due: null,
      whenDate: '2026-13-01',
    });

    const leapYearItem = makeOpenItem({
      id: 'i-leap',
      title: 'Chốt sổ năm nhuận',
      who: 'An',
      whoUserId: null,
      assigned: false,
      taskStatus: null,
      due: null,
      whenDate: '2024-02-29',
    });

    const badMeeting = {
      meetingId: 'm-hardening',
      title: '   \u202E\uD800  ',
      startedAt: 'not-a-timestamp',
      decisions: ['   \n\t\u2028  ', 'Chốt\uD800 giá\u2028   \u2029  gói A\u202E  '],
      items: [impossibleDateItem, secondImpossibleDateItem, leapYearItem],
    };

    const hardenedDigest = makeDigest({ meetings: [badMeeting] });
    const byMixedUuidOwner = filterDigestMeetings(hardenedDigest, {
      kind: 'open',
      query: 'chi hoa',
      members: membersWithNullish,
    });
    expect(byMixedUuidOwner.visibleFacts).toBe(1);
    expect(byMixedUuidOwner.meetings[0]?.items[0]?.n).toBe(3);

    const filtered = filterDigestMeetings(hardenedDigest, { kind: 'all', members: membersWithNullish });
    const viOut = formatFilteredDigestPlainText(Number.NaN as unknown as DigestFacts['days'], filtered.meetings, {
      locale: 'vi',
      members: membersWithNullish,
    });

    expect(viOut).toContain('Tuần này trong các cuộc họp của bạn (7 ngày gần đây, đã lọc)');
    expect(viOut).toContain('1. Cuộc họp');
    expect(viOut).not.toContain('- [1] Đã chốt:');
    expect(viOut).toContain('- [2] Đã chốt: Chốt giá\n\n  gói A');
    expect(viOut).toContain('- [3] Còn dở: Gửi báo giá\n\n  cho khách 🎉 (Chị Hoa | toString)');
    expect(viOut).toContain('- [4] Còn dở: Kiểm tra hợp đồng (nam@example.com | constructor)');
    expect(viOut).toContain('- [5] Còn dở: Chốt sổ năm nhuận (An | Chưa giao | Hạn: 29/02/2024)');
    expect(viOut).not.toContain('31/02/2026');
    expect(viOut).not.toContain('2026-02-31');
    expect(viOut).not.toContain('2026-13-01');
    expect(viOut).not.toContain('Hạn: )');
    expect(viOut).not.toContain('[native code]');
    expect(viOut).not.toContain('function ');
    expect(viOut).not.toMatch(/[\u2028\u2029\u202E\p{Cs}]/u);
    for (const line of viOut.split('\n')) {
      expect(line.endsWith(' ')).toBe(false);
    }

    const enOut = formatFilteredDigestPlainText(0.5 as unknown as DigestFacts['days'], filtered.meetings, {
      locale: 'en',
      members: membersWithNullish,
    });
    expect(enOut).toContain('This week in your meetings (Last 7 days, filtered)');
    expect(enOut).toContain('1. Meeting');
    expect(enOut).not.toContain('2026-02-31');
    expect(enOut).not.toContain('2026-13-01');
    expect(enOut).not.toContain('Due: )');
    expect(enOut).toContain('Due: 2024-02-29');
    expect(enOut).not.toContain('[native code]');
    expect(enOut).not.toMatch(/[\u2028\u2029\u202E\p{Cs}]/u);

    // Meeting containing only blank decisions produces empty string.
    const blankOnlyFiltered = filterDigestMeetings(
      makeDigest({
        meetings: [
          {
            meetingId: 'm-blank',
            title: 'Họp trống',
            startedAt: '2026-12-15T02:00:00.000Z',
            decisions: ['   ', '\u202E\u2028'],
            items: [],
          },
        ],
      }),
      { kind: 'all' },
    );
    expect(formatFilteredDigestPlainText(14, blankOnlyFiltered.meetings, { locale: 'vi' })).toBe('');

    // 3. Partial responses with nullish arrays in countDigestSummary and filterDigestMeetings never throw.
    const partialDigest = {
      days: 7,
      meetings: [
        null,
        { meetingId: 'm-partial', title: 'Họp thiếu mảng', startedAt: '2026-12-15T02:00:00.000Z', decisions: null, items: undefined },
      ],
      cut: false,
      empty: false,
    } as unknown as DigestFacts;
    expect(countDigestSummary(partialDigest)).toEqual({ meetings: 0, decisions: 0, open: 0, total: 0 });
    expect(filterDigestMeetings(partialDigest, { kind: 'all' })).toEqual({
      meetings: [],
      visibleFacts: 0,
      totalFacts: 0,
    });
    expect(countDigestSummary({ days: 7, meetings: undefined } as unknown as DigestFacts)).toEqual({
      meetings: 0,
      decisions: 0,
      open: 0,
      total: 0,
    });
  });
});

describe('Cross-Meeting Brief, Digest, Chat Recap, Quick-Share & Next-Meeting Workbench DOM flows (#9860)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.rpcCalls.length = 0;
    state.briefWriteResponse = null;
    state.agendaLinkError = null;
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  function mockClipboard(impl?: (text: string) => Promise<void>): string[] {
    const written: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: vi.fn(async (text: string) => {
            if (impl) await impl(text);
            written.push(text);
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    return written;
  }

  it('BriefBody filters sections, jumps to cited fact by resetting hidden filter and highlighting target row, and keeps 44px phone targets', async () => {
    const brief = makeBrief();
    const lines = briefLines(brief);
    const key = factsKeyOf(lines.map((l) => l.text));
    const briefAnswer: BriefAnswer = {
      state: 'written',
      sentences: [{ text: 'Buổi trước đã chốt giá gói kế toán.', facts: [1, 3] }],
      dropped: 0,
      factsKey: key,
      errorCode: null,
    };
    state.briefWriteResponse = briefAnswer;
    state.client.setQueryData(['org', 'get'], { role: 'member', members: [...ORG_MEMBERS] });
    state.client.setQueryData(['me', 'get'], { userId: USER_LAN });
    state.client.setQueryData(['meetings', 'brief', 'status'], {
      enabled: true,
      reason: null,
      estimate: { inputTokens: 100, outputTokens: 50, cost: null },
    });
    state.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { aiOn: true, state: 'ok', percent: 10 });

    const { container, render } = mount(
      <BriefBody slug="acme" facts={brief} target={{ meetingId: 'm-brief-1', agendaId: null }} />,
      'vi',
    );
    await render();

    // Triage filter chips with >= 44px touch targets.
    const filterGroup = container.querySelector('[data-testid="brief-filters"]');
    expect(filterGroup).not.toBeNull();
    expect(container.querySelector('[data-testid="brief-filter-all"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="brief-write"]')?.className).toContain('max-md:min-h-11');

    // Ask Vy to write brief summary.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-write"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="brief-cite-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="brief-cite-1"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="brief-sentence"]')?.textContent).toContain('Căn cứ: 1, 3');

    // Switch filter to 'items' -> decisions section [1] is hidden.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-filter-items"]'));
    });
    expect(container.querySelector('[data-testid="brief-decisions"]')).toBeNull();
    expect(container.querySelector('[data-testid="brief-items"]')).not.toBeNull();

    // Click citation [1] -> resets filter back to 'all', reveals & highlights row [1], and calls scrollIntoView.
    const scrollSpy = vi.fn();
    const originalGetById = document.getElementById.bind(document);
    (document as unknown as Record<string, unknown>).getElementById = (id: string) => {
      const node = originalGetById(id) as (FakeDomNode & { scrollIntoView?: unknown }) | null;
      if (node && !node.scrollIntoView) node.scrollIntoView = scrollSpy;
      return node;
    };

    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-cite-1"]'));
    });

    expect(container.querySelector('[data-testid="brief-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    const fact1 = container.querySelector('[data-testid="brief-fact"][data-highlighted="true"]');
    expect(fact1).not.toBeNull();
    expect(fact1?.id).toMatch(/^brief-fact-.+-acme-m-m-brief-1-1$/);
    expect(fact1?.getAttribute('data-highlighted')).toBe('true');
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    // Standalone BriefResult without onJumpToFact preserves legacy plain citation text.
    const staticHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')}>
        <BriefResult answer={briefAnswer} />
      </IntlProvider>,
    );
    expect(staticHtml).toContain('Based on: 1, 3');
  });

  it('MeetingDigest renders summary counts, kind filters, diacritic-insensitive search preserving [n], and full vs filtered copy', async () => {
    const written = mockClipboard();
    state.client.setQueryData(['org', 'get'], { role: 'member', members: [...ORG_MEMBERS] });
    state.client.setQueryData(['me', 'get'], { userId: USER_LAN });
    state.client.setQueryData(['meetings', 'digest', 'facts', { days: 7 }], makeDigest());
    state.client.setQueryData(['meetings', 'digest', 'status'], {
      enabled: true,
      reason: null,
      estimate: { inputTokens: 100, outputTokens: 50, cost: null },
    });
    state.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { aiOn: true, state: 'ok', percent: 5 });

    const { container, render } = mount(<MeetingDigest slug="acme" />, 'vi');
    await render();

    expect(container.querySelector('[data-testid="digest-summary-counts"]')?.textContent).toContain('2 cuộc họp');
    expect(container.querySelector('[data-testid="digest-summary-counts"]')?.textContent).toContain('2 quyết định');
    expect(container.querySelector('[data-testid="digest-summary-counts"]')?.textContent).toContain('2 việc còn dở');
    expect(container.querySelector('[data-testid="digest-recap"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="digest-copy-filtered"]')).toBeNull();

    // Filter to 'open' -> preserves original [2] and [4], reveals digest-copy-filtered.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-filter-open"]'));
    });
    const visibleFacts = container.querySelectorAll('[data-testid="digest-fact"]');
    expect(visibleFacts).toHaveLength(2);
    expect(visibleFacts[0]?.textContent).toContain('2');
    expect(visibleFacts[1]?.textContent).toContain('4');
    expect(container.querySelector('[data-testid="digest-filter-status"]')?.getAttribute('aria-live')).toBe('polite');
    expect(container.querySelector('[data-testid="digest-copy-filtered"]')?.className).toContain('max-md:min-h-11');

    // Copy filtered vs full copy.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-copy-filtered"]'));
      await flushMicrotasks();
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('- [2] Còn dở: Gửi báo giá Á Châu');
    expect(written[0]).not.toContain('Chốt lịch phát hành tháng 1');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="digest-copy"]'));
      await flushMicrotasks();
    });
    expect(written).toHaveLength(2);
    expect(written[1]).toContain('Chốt lịch phát hành tháng 1');

    // Search with no match -> empty state + IME-guarded Escape reset.
    const searchInput = container.querySelector('[data-testid="digest-search"]')!;
    await act(async () => {
      setInputValue(searchInput, 'khong ton tai');
    });
    expect(container.querySelector('[data-testid="digest-filter-empty"]')).not.toBeNull();

    // Escape while IME composing does NOT clear search.
    await act(async () => {
      dispatchKeyDown(searchInput, { key: 'Escape', isComposing: true });
    });
    expect(container.querySelector('[data-testid="digest-filter-empty"]')).not.toBeNull();

    // Plain Escape clears search.
    await act(async () => {
      dispatchKeyDown(searchInput, { key: 'Escape', isComposing: false });
    });
    expect(container.querySelector('[data-testid="digest-filter-empty"]')).toBeNull();
  });

  it('MeetingChatRecap supports execCopy fallback, auto-focus/select on copy failure, Ctrl/Cmd+Enter, and 1-click Select all', async () => {
    // Reject clipboard API; first allow execCommand fallback, then fail both to verify focus+select.
    mockClipboard(async () => {
      throw new Error('clipboard denied');
    });
    const execMock = vi.fn(() => true);
    state.client.setQueryData(['meetings', 'chatRecap', 'status', { meetingId: 'm-chat-1' }], makeChatRecapStatus());

    const { container, render } = mount(<MeetingChatRecap meetingId="m-chat-1" />, 'vi');
    await render();
    (document as unknown as Record<string, unknown>).execCommand = execMock;

    // Open dialog.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="chat-recap-open"]'));
    });

    const textarea = container.querySelector('[data-testid="chat-recap-lines"]') as FakeDomNode & {
      select?: ReturnType<typeof vi.fn>;
    };
    const selectSpy = vi.fn();
    textarea.select = selectSpy;

    // 1-click Select all focuses + selects without mutating text.
    const selectAllBtn = container.querySelector('[data-testid="chat-recap-select-all"]');
    expect(selectAllBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(selectAllBtn);
    });
    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="chat-recap-select-status"]')?.textContent).toBe(
      viMessages.meetings.chatRecap.selectedStatus,
    );
    expect(container.querySelector('[data-testid="chat-recap-edited-badge"]')).toBeNull();

    // IME composing Ctrl+Enter does NOT trigger copy.
    await act(async () => {
      dispatchKeyDown(textarea, { key: 'Enter', ctrlKey: true, isComposing: true });
      await flushMicrotasks();
    });
    expect(execMock).not.toHaveBeenCalled();

    // Real Ctrl+Enter triggers copy via execCopy fallback.
    await act(async () => {
      dispatchKeyDown(textarea, { key: 'Enter', ctrlKey: true });
      await flushMicrotasks();
    });
    expect(execMock).toHaveBeenCalledWith('copy');
    expect(container.querySelector('[data-testid="chat-recap-copied-status"]')).not.toBeNull();

    // When both clipboard and execCommand fail, copyFailed selects textarea cleanly.
    execMock.mockReturnValue(false);
    selectSpy.mockClear();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="chat-recap-copy"]'));
      await flushMicrotasks();
    });
    expect(selectSpy).toHaveBeenCalled();
    expect(container.textContent).toContain(viMessages.meetings.chatRecap.copyError);

    // Direct ChatRecapBody SSR sanity check.
    const html = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')}>
        <ChatRecapBody
          status={makeChatRecapStatus()}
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
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="chat-recap-select-all"');
  });

  it('MeetingQuickShareSheet renders readiness strip, handles Ctrl/Cmd+Enter copy, and auto-selects on copy failure', async () => {
    const written = mockClipboard();
    state.client.setQueryData(['org', 'get'], { role: 'member', members: [...ORG_MEMBERS] });

    const { container, render } = mount(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="m-qs-1"
        title="Họp giao ban"
        results={makeResults()}
        initialTab="zalo"
      />,
      'vi',
    );
    await render();

    expect(container.querySelector('[data-testid="quick-share-readiness-stage"]')?.textContent).toBe(
      viMessages.meetings.quickShare.stagePublished,
    );
    expect(container.querySelector('[data-testid="quick-share-readiness-decisions"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-testid="quick-share-readiness-items"]')?.textContent).toContain('1');

    const preview = container.querySelector('[data-testid="quick-share-copy-preview"]') as FakeDomNode & {
      select?: ReturnType<typeof vi.fn>;
    };
    const selectSpy = vi.fn();
    preview.select = selectSpy;

    // IME Ctrl+Enter ignored.
    await act(async () => {
      dispatchKeyDown(preview, { key: 'Enter', metaKey: true, isComposing: true });
      await flushMicrotasks();
    });
    expect(written).toHaveLength(0);

    // Cmd+Enter copies plain text.
    await act(async () => {
      dispatchKeyDown(preview, { key: 'Enter', metaKey: true });
      await flushMicrotasks();
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('Họp giao ban');

    // Clipboard failure auto-selects preview textarea.
    mockClipboard(async () => {
      throw new Error('denied');
    });
    (document as unknown as Record<string, unknown>).execCommand = vi.fn(() => false);
    selectSpy.mockClear();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="quick-share-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(selectSpy).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copyFailed,
    );
  });

  it('MeetingNextMeeting supports selective agenda checkboxes, live X/Y counter, Select all/Clear, button confirmation, and copy fallback textarea', async () => {
    const written = mockClipboard();
    state.client.setQueryData(['meetings', 'next', 'status', { meetingId: 'm-next-1' }], makeNextStatus());

    const { container, render } = mount(<MeetingNextMeeting meetingId="m-next-1" />, 'vi');
    await render();

    expect(container.querySelector('[data-testid="next-agenda-selected-count"]')?.textContent).toBe('Đã chọn 3/3');
    const toggleAllBtn = container.querySelector('[data-testid="next-agenda-toggle-all"]');
    expect(toggleAllBtn?.className).toContain('max-md:min-h-11');
    expect(toggleAllBtn?.textContent).toBe(viMessages.meetings.next.clearSelection);

    // Uncheck second item ('Gửi hợp đồng').
    await act(async () => {
      clickNode(container.querySelector('[data-testid="next-agenda-item-1"]'));
    });
    expect(container.querySelector('[data-testid="next-agenda-selected-count"]')?.textContent).toBe('Đã chọn 2/3');
    expect(toggleAllBtn?.textContent).toBe(viMessages.meetings.next.selectAll);

    // Copy includes only checked items and shows temporary button label confirmation.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="next-copy"]'));
      await flushMicrotasks();
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('- Chốt báo giá');
    expect(written[0]).not.toContain('- Gửi hợp đồng');
    expect(written[0]).toContain('- Xác nhận lịch triển khai');
    expect(container.querySelector('[data-testid="next-copy"]')?.textContent).toBe(
      viMessages.meetings.next.copiedLabel,
    );

    // Select all restores 3/3; Clear selection sets 0/3.
    await act(async () => {
      clickNode(toggleAllBtn);
    });
    expect(container.querySelector('[data-testid="next-agenda-selected-count"]')?.textContent).toBe('Đã chọn 3/3');

    // Clipboard failure shows read-only fallback textarea.
    mockClipboard(async () => {
      throw new Error('denied');
    });
    (document as unknown as Record<string, unknown>).execCommand = vi.fn(() => false);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="next-copy"]'));
      await flushMicrotasks();
    });
    const fallbackArea = container.querySelector('[data-testid="next-copy-fallback"]') as
      | (FakeDomNode & { defaultValue?: string })
      | null;
    expect(fallbackArea).not.toBeNull();
    expect(fallbackArea?.value || fallbackArea?.defaultValue).toContain('- Gửi hợp đồng');

    // Dialog open-items fallback supports selective checkboxes & disables copy when 0 selected.
    state.client.setQueryData(['meetings', 'next', 'status', { meetingId: 'm-next-empty' }], {
      ...makeNextStatus({ meetingId: 'm-next-empty', candidates: [], suggestions: [], agenda: [] }),
    });
    await render(
      <MeetingNextMeeting
        meetingId="m-next-empty"
        inDialog
        fallbackTitle="Họp nội bộ"
        fallbackAgenda={['Việc 1', 'Việc 2']}
      />,
    );
    expect(container.querySelector('[data-testid="next-fallback-selected-count"]')?.textContent).toBe('Đã chọn 2/2');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="next-fallback-toggle-all"]'));
    });
    expect(container.querySelector('[data-testid="next-fallback-selected-count"]')?.textContent).toBe('Đã chọn 0/2');
    expect(container.querySelector('[data-testid="next-copy-open-items"]')?.disabled).toBe(true);
  });

  it('AgendaAttach resets dismissed state on meetingId change with 44px touch targets and polite feedback; TodayAgenda shows search at >= 4 events', async () => {
    const ev1 = makeEvent({ id: 'ev-1', title: 'Họp sáng với Á Châu' });
    const ev2 = makeEvent({ id: 'ev-2', title: 'Họp kỹ thuật Zoom', joinUrl: 'https://us02web.zoom.us/j/123' });
    const ev3 = makeEvent({ id: 'ev-3', title: 'Họp tài chính quý 4' });
    const ev4 = makeEvent({ id: 'ev-4', title: 'Họp nhân sự định kỳ' });

    state.client.setQueryData(['meetings', 'agenda', 'suggest', { meetingId: 'm-a' }], {
      linked: null,
      suggestion: ev1,
    });
    state.client.setQueryData(['meetings', 'agenda', 'suggest', { meetingId: 'm-b' }], {
      linked: null,
      suggestion: ev2,
    });

    const { container, render } = mount(<AgendaAttach meetingId="m-a" />, 'vi');
    await render();

    expect(container.querySelector('[data-testid="meeting-agenda-attach"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="meeting-agenda-attach-no"]')?.className).toContain('max-md:min-h-11');

    // Dismiss on m-a -> card hides; switching to m-b resets dismissed and shows m-b's suggestion!
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-agenda-attach-no"]'));
    });
    expect(container.querySelector('[data-testid="meeting-agenda-suggestion"]')).toBeNull();

    await render(<AgendaAttach meetingId="m-b" />);
    expect(container.querySelector('[data-testid="meeting-agenda-suggestion"]')).not.toBeNull();
    expect(container.textContent).toContain('Họp kỹ thuật Zoom');

    // Attaching triggers polite status confirmation.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-agenda-attach"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-agenda-attach-status"]')?.getAttribute('aria-live')).toBe(
      'polite',
    );
    expect(container.querySelector('[data-testid="meeting-agenda-attach-status"]')?.textContent).toBe(
      viMessages.meetings.agenda.attachedStatus,
    );

    // TodayAgenda shows search input when >= 4 events, filters diacritic-insensitively, and announces politely.
    state.client.setQueryData(['calendar', 'providers'], ['google_calendar']);
    state.client.setQueryData(['org', 'get'], { role: 'member', members: [...ORG_MEMBERS] });
    state.client.setQueryData(['me', 'get'], { userId: USER_LAN });
    state.client.setQueryData(['meetings', 'today', 'facts'], {
      enabled: true,
      totalMinutes: 240,
      items: [
        { event: ev1, brief: EMPTY_BRIEF },
        { event: ev2, brief: EMPTY_BRIEF },
        { event: ev3, brief: EMPTY_BRIEF },
        { event: ev4, brief: EMPTY_BRIEF },
      ],
    });
    await render(<TodayAgenda slug="acme" nowMs={Date.parse('2026-12-18T01:00:00.000Z')} />);
    const todaySearch = container.querySelector('[data-testid="meeting-agenda-search"]');
    expect(todaySearch).not.toBeNull();
    expect(todaySearch?.className).toContain('max-md:min-h-11');

    await act(async () => {
      setInputValue(todaySearch!, 'tai chinh');
    });
    expect(container.querySelectorAll('[data-testid="meeting-agenda-event"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-agenda-filter-status"]')?.getAttribute('aria-live')).toBe(
      'polite',
    );
    expect(container.querySelector('[data-testid="meeting-agenda-filter-status"]')?.textContent).toContain('1');

    // Escape clears TodayAgenda search.
    await act(async () => {
      dispatchKeyDown(todaySearch!, { key: 'Escape' });
    });
    expect(container.querySelectorAll('[data-testid="meeting-agenda-event"]')).toHaveLength(4);
  });

  it('execCopyFallback cleans up its temporary textarea and restores keyboard focus when still connected (#10633)', () => {
    const body = domHarness.installScopedDom();
    const copyButton = new FakeDomNode(1, 'button');
    body.appendChild(copyButton);
    copyButton.focus();
    expect(document.activeElement).toBe(copyButton);

    const execMock = vi.fn(() => true);
    (document as unknown as Record<string, unknown>).execCommand = execMock;

    expect(execCopyFallback('Tóm tắt cuộc họp')).toBe(true);
    expect(execMock).toHaveBeenCalledWith('copy');
    expect(body.querySelectorAll('textarea')).toHaveLength(0);
    expect(document.activeElement).toBe(copyButton);

    // Restores focus and removes temp textarea even when execCommand throws.
    execMock.mockImplementationOnce(() => {
      throw new Error('copy failed');
    });
    expect(execCopyFallback('Tóm tắt cuộc họp')).toBe(false);
    expect(body.querySelectorAll('textarea')).toHaveLength(0);
    expect(document.activeElement).toBe(copyButton);

    // Does not call focus() when previouslyFocused is detached during copy.
    const detachedButton = new FakeDomNode(1, 'button');
    const detachedFocusSpy = vi.spyOn(detachedButton, 'focus');
    body.appendChild(detachedButton);
    detachedButton.focus();
    detachedFocusSpy.mockClear();
    execMock.mockImplementationOnce(() => {
      body.removeChild(detachedButton);
      return true;
    });
    expect(execCopyFallback('Tóm tắt cuộc họp')).toBe(true);
    expect(body.querySelectorAll('textarea')).toHaveLength(0);
    expect(detachedFocusSpy).not.toHaveBeenCalled();
  });
});

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

function collectLeafStrings(obj: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') {
      out.push(v);
    } else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafStrings(v as Record<string, unknown>));
    }
  }
  return out;
}

describe('i18n parity and brand safety across all 6 scoped meetings sub-objects (#9860)', () => {
  const sections = ['agenda', 'digest', 'brief', 'quickShare', 'next', 'chatRecap'] as const;

  it('keeps 100% VI/EN key parity with zero em dashes and zero forbidden brand strings', () => {
    for (const section of sections) {
      const enObj = en.meetings[section] as unknown as Record<string, unknown>;
      const viObj = viMessages.meetings[section] as unknown as Record<string, unknown>;
      expect(collectKeyPaths(viObj)).toEqual(collectKeyPaths(enObj));

      for (const value of [...collectLeafStrings(enObj), ...collectLeafStrings(viObj)]) {
        expect(value).not.toContain('\u2014');
        expect(value).not.toMatch(/\{(gm|finance|sales|marketing|system)\}/u);
      }
    }
  });
});
