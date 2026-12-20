// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for Formal Minutes & Post-Meeting Distribution Workbench (#9744):
// active-mode (original/translated/bilingual) formal minutes copy for readers & recorders with edited place & taint gating,
// editable Zalo/Group Chat Recap preview with live line/char counter & Vy tainted badge, Quick Share concise/full toggle,
// Follow-up Email plain-text copy fallback, Next-Meeting copy timer cleanup, ARIA/44px touch targets, and vi/en parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ActionItemView,
  ChatRecapAnswer,
  ChatRecapStatus,
  FollowupDraft,
  MeetingResults,
  MinutesVersion,
  NextMeetingStatus,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { buildMinutes, type MinutesMeeting, type MinutesModel } from '../src/lib/minutes.ts';
import {
  canCopyFormalMinutes,
  countLinesAndChars,
  cutCodePoints,
  formatConciseChatRecapPlainText,
  formatFollowupEmailPlainText,
  formatFormalMinutesPlainText,
} from '../src/lib/meeting-minutes-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000009744';
const MEETING_B = '00000000-0000-4000-8000-000000009745';
const USER_REC = '11111111-1111-4111-8111-111111111111';
const USER_LAN = '22222222-2222-4222-8222-222222222222';
const USER_UNKNOWN = '33333333-3333-4333-8333-333333333333';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  routeParams: { slug: 'cong-ty', id: '00000000-0000-4000-8000-000000009744' },
  rpcCalls: [] as string[],
  chatRecapAnswer: null as ChatRecapAnswer | null,
  followupWordingResult: null as { ai: 'used'; words: { lead: string; closing: string } } | null,
  applyMinutesVersionOverride: null as
    | ((
        model: MinutesModel,
        version: MinutesVersion,
        actual: typeof import('../src/lib/minutes.ts').applyMinutesVersion,
      ) => MinutesModel)
    | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const route = path.join('.');
            const meetingId = opts?.input?.meetingId;
            const key = meetingId ? [...path, meetingId] : path;
            return {
              queryKey: key,
              queryFn: async () => {
                const cached = state.client.getQueryData(key) ?? state.client.getQueryData(path);
                if (cached !== undefined) return cached;
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            return meetingId ? [...path, meetingId] : path;
          };
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.rpcCalls.push(route);
            if (route === 'meetings.chatRecap.write') {
              return (
                state.chatRecapAnswer ?? {
                  state: 'written',
                  errorCode: null,
                  lines: ['• Vy viết lại: Chốt ngân sách Q1.', '• Lan gửi báo giá thứ Sáu.'],
                  total: 2,
                  dropped: 0,
                }
              );
            }
            if (route === 'meetings.followup.wording') {
              return (
                state.followupWordingResult ?? {
                  ai: 'used',
                  words: {
                    lead: 'Vy viết lời mở đầu mới.',
                    closing: 'Vy viết lời kết mới.',
                  },
                }
              );
            }
            return { ok: true, input };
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

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'] }),
}));

vi.mock('../src/lib/minutes.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/minutes.ts')>();
  return {
    ...actual,
    applyMinutesVersion: (model: MinutesModel, version: MinutesVersion) =>
      state.applyMinutesVersionOverride
        ? state.applyMinutesVersionOverride(model, version, actual.applyMinutesVersion)
        : actual.applyMinutesVersion(model, version),
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <a {...rest}>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => state.routeParams,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const DialogCtx = createContext<{ open: boolean; onOpenChange: (next: boolean) => void }>({
    open: false,
    onOpenChange: () => undefined,
  });
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => h(DialogCtx.Provider, { value: { open, onOpenChange: onOpenChange ?? (() => undefined) } }, children),
    DialogTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) => {
      const ctx = useContext(DialogCtx);
      const rawProps = (render && typeof render === 'object' && 'props' in render ? (render as { props: Record<string, unknown> }).props : {}) as Record<string, unknown>;
      return h(
        'button',
        {
          type: 'button',
          className: rawProps.className,
          'data-testid': rawProps['data-testid'],
          'aria-label': rawProps['aria-label'],
          onClick: () => ctx.onOpenChange(true),
        },
        children,
      );
    },
    DialogContent: ({ children }: { children?: ReactNode }) => {
      const ctx = useContext(DialogCtx);
      return ctx.open ? h('div', { role: 'dialog', 'data-slot': 'dialog-content' }, children) : null;
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange: (v: string) => void }>({
    value: '',
    onValueChange: () => undefined,
  });
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
    }: {
      value?: string;
      onValueChange?: (v: string) => void;
      children?: ReactNode;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value: value ?? '', onValueChange: onValueChange ?? (() => undefined) } },
        h('div', { 'data-slot': 'tabs' }, children),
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
          onClick: () => ctx.onValueChange(value),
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

vi.mock('../src/components/meeting-minutes-docx.tsx', () => ({
  MinutesDocxButton: () => null,
}));

vi.mock('../src/components/meeting-minutes-sign-handoff.tsx', () => ({
  canCreateMeetingMinutesEnvelope: () => false,
  MeetingMinutesSignHandoff: () => null,
}));

vi.mock('../src/lib/print.ts', () => ({
  usePrintInLight: () => undefined,
}));

vi.mock('../src/lib/screen-title.ts', () => ({
  useScreenTitle: () => undefined,
}));

// Install scoped DOM before loading react-dom/client so React 19 attaches listeners on FakeDomNode cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingMinutesPage } = await import('../src/routes/meeting-minutes.tsx');
const { MeetingChatRecap } = await import('../src/components/meeting-chat-recap.tsx');
const { MeetingQuickShareSheet } = await import('../src/components/meeting-quick-share.tsx');
const { FollowupForm } = await import('../src/components/meeting-followup.tsx');
const { MeetingNextMeeting } = await import('../src/components/meeting-next.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function fieldValue(node: FakeDomNode | null | undefined): string {
  if (!node) return '';
  if (node.value !== '') return node.value;
  const def = (node as unknown as { defaultValue?: string }).defaultValue;
  return typeof def === 'string' ? def : '';
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

const sampleItem = (over: Partial<ActionItemView> = {}): ActionItemView => ({
  id: 'i1',
  stage: 'published',
  status: 'accepted',
  title: 'Gửi báo giá gói chuẩn',
  who: 'chị Lan',
  whoUserId: USER_LAN,
  when: 'thứ Sáu',
  whenDate: '2026-12-18',
  transcriptSeconds: 45,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: true,
  suggestion: null,
  ...over,
});

const sampleResult = (
  stage: 'draft' | 'published',
  summary: string,
  decisions: string[] = ['Chốt gói pilot 3 tháng'],
  tainted = false,
): NonNullable<MeetingResults['published']> => ({
  id: `res-${stage}`,
  feature: 'manual',
  stage,
  summary,
  decisions,
  tainted,
});

const sampleResults = (over: Partial<MeetingResults> = {}): MeetingResults => ({
  meetingId: MEETING_A,
  isRecorder: true,
  published: sampleResult('published', 'Thống nhất phạm vi triển khai Q1.'),
  draft: null,
  items: [sampleItem()],
  transcriptDraft: 0,
  transcriptUnread: 0,
  transcriptUnreadKey: '',
  ...over,
});

const enVersion: MinutesVersion = {
  language: 'en',
  publishedAt: '2026-12-18T01:00:00.000Z',
  segments: [
    { key: 'summary', text: 'Aligned on Q1 rollout scope.' },
    { key: 'decision:0', text: 'Approved 3-month pilot package' },
    { key: 'item:i1', text: 'Send standard package quote' },
  ],
};

describe('meeting-minutes-workbench pure helpers (#9744)', () => {
  const baseMeeting: MinutesMeeting = {
    startedAt: '2026-12-18T02:00:00.000Z', // 09:00 Vietnam time
    createdAt: '2026-12-18T01:55:00.000Z',
    endedAt: '2026-12-18T03:00:00.000Z', // 10:00 Vietnam time
    recorderUserId: USER_REC,
    readers: [USER_LAN, USER_UNKNOWN],
    summaryTemplate: 'general',
    minutesTemplate: null,
  };

  it('counts lines and Unicode code points accurately', () => {
    expect(countLinesAndChars('')).toEqual({ lines: 0, chars: 0 });
    expect(countLinesAndChars('   \n  ')).toEqual({ lines: 0, chars: 6 });
    expect(countLinesAndChars('• Dòng 1 😀\r\n• Dòng 2')).toEqual({ lines: 2, chars: 19 });
  });

  it('gates formal minutes copy for readers (published only) and recorders (published or reviewed draft, blocking tainted)', () => {
    const pub = sampleResults();
    expect(canCopyFormalMinutes({ isRecorder: false, published: pub.published, draft: null, items: pub.items })).toBe(true);
    expect(canCopyFormalMinutes({ isRecorder: true, published: pub.published, draft: null, items: pub.items })).toBe(true);

    const manualDraft = sampleResults({ published: null, draft: sampleResult('draft', 'Nháp tự gõ', [], false), items: [] });
    expect(canCopyFormalMinutes({ isRecorder: false, published: null, draft: manualDraft.draft, items: [] })).toBe(false);
    expect(canCopyFormalMinutes({ isRecorder: true, published: null, draft: manualDraft.draft, items: [] })).toBe(true);

    // Unreviewed AI-tainted draft summary, tainted item, or unread transcript lines are blocked.
    expect(
      canCopyFormalMinutes({
        isRecorder: true,
        published: null,
        draft: sampleResult('draft', 'Vy nháp', [], true),
        items: [],
      }),
    ).toBe(false);
    expect(
      canCopyFormalMinutes({
        isRecorder: true,
        published: null,
        draft: sampleResult('draft', 'Nháp', [], false),
        items: [sampleItem({ stage: 'draft', tainted: true })],
      }),
    ).toBe(false);
    expect(
      canCopyFormalMinutes({
        isRecorder: true,
        published: null,
        draft: sampleResult('draft', 'Nháp', [], false),
        items: [],
        transcriptUnread: 2,
      }),
    ).toBe(false);
  });

  it('formats formal minutes for original, translated, and bilingual modes with edited place and strips raw UUIDs and bidi chars', () => {
    const names: Record<string, string> = {
      [USER_REC]: 'Anh Nam',
      [USER_LAN]: 'Chị Lan\u202E',
      [USER_UNKNOWN]: USER_UNKNOWN,
    };
    const model = buildMinutes(baseMeeting, sampleResults(), (uid) => names[uid] ?? uid);

    const orig = formatFormalMinutesPlainText({
      company: 'Công ty Ánh Dương',
      title: 'Họp giao ban\tQ1\u200F',
      place: '  Phòng họp\ntầng 3\u202E ',
      model,
      translatedVersion: enVersion,
      displayMode: 'original',
      locale: 'vi',
    });
    expect(orig).toContain('CÔNG TY ÁNH DƯƠNG');
    expect(orig).toContain('BIÊN BẢN CUỘC HỌP');
    expect(orig).toContain('V/v: Họp giao ban Q1');
    expect(orig).toContain('Địa điểm: Phòng họp tầng 3');
    expect(orig).toContain('Anh Nam (Người ghi biên bản), Chị Lan');
    expect(orig).not.toContain(USER_UNKNOWN);
    expect(orig).not.toContain('\u202E');
    expect(orig).not.toContain('\u200F');
    expect(orig).toContain('Thống nhất phạm vi triển khai Q1.');
    expect(orig).toContain('1. Gửi báo giá gói chuẩn (Chị Lan | Hạn: 18/12/2026)');

    const tr = formatFormalMinutesPlainText({
      company: 'Ánh Dương Co.',
      title: 'Q1 Weekly Sync',
      place: 'Room 3',
      model,
      translatedVersion: enVersion,
      displayMode: 'translated',
      locale: 'vi',
    });
    expect(tr).toContain('MEETING MINUTES');
    expect(tr).toContain('Place: Room 3');
    expect(tr).toContain('Aligned on Q1 rollout scope.');
    expect(tr).toContain('1. Approved 3-month pilot package');
    expect(tr).toContain('1. Send standard package quote (Chị Lan | Due: 18/12/2026)');
    expect(tr).not.toContain('Thống nhất phạm vi triển khai Q1.');

    const bi = formatFormalMinutesPlainText({
      company: 'Công ty Ánh Dương',
      title: 'Họp giao ban Q1',
      place: 'Phòng họp tầng 3',
      model,
      translatedVersion: enVersion,
      displayMode: 'bilingual',
      locale: 'vi',
    });
    expect(bi).toContain('Thống nhất phạm vi triển khai Q1.');
    expect(bi).toContain('[Bản dịch]\nAligned on Q1 rollout scope.');
    expect(bi).toContain('1. Chốt gói pilot 3 tháng\n   Approved 3-month pilot package');
    expect(bi).toContain('1. Gửi báo giá gói chuẩn (Chị Lan | Hạn: 18/12/2026)\n   Send standard package quote');
  });

  it('formats reviewed draft fallback and blocks tainted draft fallback', () => {
    const draftOnly = sampleResults({
      published: null,
      draft: sampleResult('draft', 'Nháp thủ công', ['Chốt lịch test'], false),
      items: [sampleItem({ stage: 'draft', whoUserId: null, who: USER_UNKNOWN })],
    });
    const model = buildMinutes(baseMeeting, draftOnly, () => 'Anh Nam');
    expect(
      formatFormalMinutesPlainText({
        company: 'Ánh Dương',
        title: 'Họp tuần',
        place: 'Online',
        model,
        draftFallback: { summary: 'Vy nháp', decisions: [], items: [], tainted: true },
      }),
    ).toBe('');

    expect(
      formatFormalMinutesPlainText({
        company: 'Ánh Dương',
        title: 'Họp tuần',
        place: 'Online',
        model,
        draftFallback: { summary: '-', decisions: [], items: [], tainted: false },
      }),
    ).toBe('');

    const text = formatFormalMinutesPlainText({
      company: 'Ánh Dương',
      title: 'Họp tuần',
      place: 'Online',
      model,
      draftFallback: {
        summary: 'Nháp thủ công',
        decisions: ['Chốt lịch test'],
        items: [{ title: 'Kiểm tra báo giá', who: USER_UNKNOWN, whenDate: '2026-12-20' }],
        tainted: false,
      },
    });
    expect(text).toContain('BIÊN BẢN CUỘC HỌP (Bản nháp)');
    expect(text).toContain('Địa điểm: Online');
    expect(text).toContain('Nháp thủ công');
    expect(text).toContain('1. Kiểm tra báo giá (Hạn: 20/12/2026)');
    expect(text).not.toContain(USER_UNKNOWN);
  });

  it('formats concise Zalo/Group Chat recap safely without contact leaks, raw UUIDs, or unreviewed tainted drafts', () => {
    expect(
      formatConciseChatRecapPlainText({
        title: 'Họp tuần',
        language: 'vi',
        published: false,
        tainted: true,
        decisions: ['Chốt ngân sách'],
        items: [],
      }),
    ).toBe('');

    const recap = formatConciseChatRecapPlainText({
      title: 'Họp triển khai Q1',
      language: 'vi',
      published: true,
      decisions: ['Chốt gói chuẩn', 'Gọi khách 0901234567'],
      items: [
        { title: 'Gửi hợp đồng', who: 'Chị Lan', whenDate: '2026-12-18' },
        { title: 'Rà soát ngân sách', who: 'nam@example.test', whenDate: '2026-12-19' },
        { title: 'Cập nhật lịch', who: USER_UNKNOWN, when: 'Thứ Bảy' },
        { title: 'Gửi mail tới admin@example.test', who: 'Hùng', when: 'Mai' },
      ],
    });
    expect(recap).toContain('Họp triển khai Q1');
    expect(recap).toContain('• Chốt gói chuẩn');
    expect(recap).not.toContain('0901234567');
    expect(recap).toContain('• Gửi hợp đồng (Chị Lan, 18/12/2026)');
    expect(recap).toContain('• Rà soát ngân sách (19/12/2026)');
    expect(recap).not.toContain('nam@example.test');
    expect(recap).toContain('• Cập nhật lịch (Thứ Bảy)');
    expect(recap).not.toContain(USER_UNKNOWN);
    expect(recap).not.toContain('admin@example.test');
  });

  it('formats follow-up email plain text for structured, bilingual, and personal_note styles while blocking unreviewed Vy text', () => {
    expect(
      formatFollowupEmailPlainText({
        style: 'structured',
        lang: 'vi',
        subject: 'Tóm tắt họp',
        greeting: 'Chào anh chị,',
        lead: 'Cảm ơn mọi người.',
        closing: 'Trân trọng.',
        taintedUnreviewed: true,
      }),
    ).toBe('');

    const structured = formatFollowupEmailPlainText({
      style: 'structured',
      lang: 'en',
      subject: 'Weekly sync recap',
      greeting: 'Hi team,',
      lead: 'Thanks for joining today.',
      closing: 'Best regards,',
      facts: {
        summary: 'Aligned on Q1 scope.',
        decisions: ['Approve pilot'],
        items: [{ title: 'Send contract', who: USER_UNKNOWN, when: 'Friday' }],
      },
      secondary: {
        lang: 'vi',
        facts: {
          summary: 'Thống nhất phạm vi Q1.',
          decisions: ['Chốt gói pilot'],
          items: [{ title: 'Gửi hợp đồng', who: 'Lan', when: 'Thứ Sáu' }],
        },
      },
    });
    expect(structured).toContain('Subject: Weekly sync recap');
    expect(structured).toContain('Hi team,');
    expect(structured).toContain('Decisions:\n- Approve pilot');
    expect(structured).toContain('- Send contract (Due: Friday)');
    expect(structured).not.toContain(USER_UNKNOWN);
    expect(structured).toContain('Included translation:');
    expect(structured).toContain('Thống nhất phạm vi Q1.');
    expect(structured).toContain('Best regards,');

    const personal = formatFollowupEmailPlainText({
      style: 'personal_note',
      lang: 'vi',
      subject: 'Cảm ơn anh chị đã tham dự',
      noteBody: 'Xin chào anh chị,\n\nRất vui được trao đổi hôm nay.',
    });
    expect(personal).toBe('Tiêu đề: Cảm ơn anh chị đã tham dự\n\nXin chào anh chị,\n\nRất vui được trao đổi hôm nay.');
  });

  it('validates Gregorian calendar dates strictly via UTC round-trip and falls back to spoken when (#10556)', () => {
    const draftModel = buildMinutes(
      baseMeeting,
      sampleResults({ published: null, draft: sampleResult('draft', 'Nháp', [], false), items: [] }),
      () => 'Anh Nam',
    );

    const draftTextVi = formatFormalMinutesPlainText({
      company: 'Ánh Dương',
      title: 'Họp lịch biểu',
      model: draftModel,
      locale: 'vi',
      draftFallback: {
        summary: 'Kiểm tra ngày hạn',
        decisions: [],
        items: [
          { title: 'Ngày nhuận hợp lệ', who: 'Lan', whenDate: '2028-02-29', when: 'Cuối tháng 2' },
          { title: 'Năm thế kỷ nhuận', who: 'Lan', whenDate: '2000-02-29', when: 'Tháng 2' },
          { title: 'Ngày 31 tháng 2 bất hợp lệ', who: 'Lan', whenDate: '2026-02-31', when: 'Thứ Sáu\u2028tuần này' },
          { title: 'Ngày 31 tháng 4 bất hợp lệ', who: 'Lan', whenDate: '2026-04-31', when: 'Cuối tháng 4' },
          { title: 'Tháng 13 bất hợp lệ', who: 'Lan', whenDate: '2026-13-45', when: '' },
          { title: 'Ngày 0000 bất hợp lệ', who: 'Lan', whenDate: '0000-00-00', when: 'Tuần sau' },
          { title: 'Năm không nhuận', who: 'Lan', whenDate: '2026-02-29', when: '' },
          { title: 'Thế kỷ không nhuận', who: 'Lan', whenDate: '2100-02-29', when: '' },
        ],
        tainted: false,
      },
    });
    expect(draftTextVi).toContain('1. Ngày nhuận hợp lệ (Lan | Hạn: 29/02/2028)');
    expect(draftTextVi).toContain('2. Năm thế kỷ nhuận (Lan | Hạn: 29/02/2000)');
    expect(draftTextVi).toContain('3. Ngày 31 tháng 2 bất hợp lệ (Lan | Hạn: Thứ Sáu tuần này)');
    expect(draftTextVi).toContain('4. Ngày 31 tháng 4 bất hợp lệ (Lan | Hạn: Cuối tháng 4)');
    expect(draftTextVi).toContain('5. Tháng 13 bất hợp lệ (Lan)');
    expect(draftTextVi).toContain('6. Ngày 0000 bất hợp lệ (Lan | Hạn: Tuần sau)');
    expect(draftTextVi).toContain('7. Năm không nhuận (Lan)');
    expect(draftTextVi).toContain('8. Thế kỷ không nhuận (Lan)');
    expect(draftTextVi).not.toContain('31/02/2026');
    expect(draftTextVi).not.toContain('31/04/2026');
    expect(draftTextVi).not.toContain('45/13/2026');
    expect(draftTextVi).not.toContain('00/00/0000');
    expect(draftTextVi).not.toContain('29/02/2026');
    expect(draftTextVi).not.toContain('29/02/2100');

    // Also verifies year < 100 UTC round-trip (proleptic Gregorian leap vs non-leap) and English ISO output in Zalo recap.
    const recapEn = formatConciseChatRecapPlainText({
      title: 'Calendar checks',
      language: 'en',
      published: true,
      decisions: [],
      items: [
        { title: 'Valid leap day', who: 'Lan', whenDate: '2028-02-29' },
        { title: 'Year under 100 valid leap', who: 'Lan', whenDate: '0004-02-29' },
        { title: 'Year under 100 invalid leap', who: 'Lan', whenDate: '0050-02-29', when: 'Next week' },
        { title: 'Invalid month 13', who: 'Lan', whenDate: '2026-13-01', when: '' },
      ],
    });
    expect(recapEn).toContain('• Valid leap day (Lan, 2028-02-29)');
    expect(recapEn).toContain('• Year under 100 valid leap (Lan, 0004-02-29)');
    expect(recapEn).toContain('• Year under 100 invalid leap (Lan, Next week)');
    expect(recapEn).toContain('• Invalid month 13 (Lan)');
    expect(recapEn).not.toContain('0050-02-29');
    expect(recapEn).not.toContain('2026-13-01');
  });

  it('sanitizes Unicode line/paragraph separators (U+0085, U+2028, U+2029) and lone surrogates consistently (#10556)', () => {
    expect(countLinesAndChars('Dòng 1\u0085Dòng 2\u2028Dòng 3\u2029Dòng 4')).toEqual({ lines: 4, chars: 27 });
    expect(countLinesAndChars('\u0085\u2028\u2029')).toEqual({ lines: 0, chars: 3 });
    expect(countLinesAndChars('A\uD800B\uDC00C')).toEqual({ lines: 1, chars: 5 });

    const email = formatFollowupEmailPlainText({
      style: 'personal_note',
      lang: 'en',
      subject: 'Sync\u0085Bcc: evil@example.test\u2028X-Inject: 1\u2029End\uD800',
      noteBody: 'Line 1\u0085Line 2\u2028Line 3\u2029Line 4\uDC00',
    });
    expect(email.isWellFormed()).toBe(true);
    const [subjectLine, bodyBlock] = email.split('\n\n');
    expect(subjectLine).toBe('Subject: Sync Bcc: evil@example.test X-Inject: 1 End\uFFFD');
    expect(subjectLine).not.toMatch(/[\r\n\u0085\u2028\u2029]/);
    expect(bodyBlock).toBe('Line 1\nLine 2\nLine 3\nLine 4\uFFFD');

    const model = buildMinutes(
      baseMeeting,
      sampleResults({
        published: sampleResult('published', 'Đoạn 1\u0085Đoạn 2\u2028Đoạn 3\u2029Đoạn 4\uD800', ['Chốt\u2028gói\u2029chuẩn']),
      }),
      () => 'Anh Nam\u0085Phòng IT',
    );
    const formatted = formatFormalMinutesPlainText({
      company: 'Ánh\u2028Dương\uDC00',
      title: 'Họp\u0085giao\u2029ban',
      place: 'Tầng\u20283\u0085Phòng A',
      model,
    });
    expect(formatted.isWellFormed()).toBe(true);
    expect(formatted).not.toMatch(/[\u0085\u2028\u2029]/);
    expect(formatted).toContain('ÁNH DƯƠNG\uFFFD');
    expect(formatted).toContain('V/v: Họp giao ban');
    expect(formatted).toContain('Địa điểm: Tầng 3 Phòng A');
    expect(formatted).toContain('Thành phần tham dự: Anh Nam Phòng IT (Người ghi biên bản)');
    expect(formatted).toContain('Đoạn 1\nĐoạn 2\nĐoạn 3\nĐoạn 4\uFFFD');
    expect(formatted).toContain('1. Chốt gói chuẩn');
  });

  it('guards cutCodePoints against max <= 1, non-finite limits, and unpaired surrogates (#10556)', () => {
    expect(cutCodePoints('Xin chào', 0)).toBe('');
    expect(cutCodePoints('Xin chào', -5)).toBe('');
    expect(cutCodePoints('Xin chào', 0.5)).toBe('');
    expect(cutCodePoints('Xin chào', Number.NaN)).toBe('');
    expect(cutCodePoints('Xin chào', Number.POSITIVE_INFINITY)).toBe('');
    expect(cutCodePoints('Xin chào', Number.NEGATIVE_INFINITY)).toBe('');
    expect(cutCodePoints('Xin chào', 1)).toBe('…');
    expect(cutCodePoints('A', 1)).toBe('A');
    expect(cutCodePoints('😀', 1)).toBe('😀');
    expect(cutCodePoints('', 1)).toBe('');
    expect(cutCodePoints('Xin chào', 4)).toBe('Xin…');
    expect(cutCodePoints('😀😁😂😃', 3)).toBe('😀😁…');
    const shortSurrogate = cutCodePoints('A\uD800B', 5);
    expect(shortSurrogate).toBe('A\uFFFDB');
    expect(shortSurrogate.isWellFormed()).toBe(true);
    const truncatedSurrogate = cutCodePoints('A\uD800BC', 3);
    expect(truncatedSurrogate).toBe('A\uFFFD…');
    expect(truncatedSurrogate.isWellFormed()).toBe(true);
  });

  it('fails closed in canCopyFormalMinutes on NaN, negative, or non-finite transcriptUnread (#10556)', () => {
    const cleanDraft = sampleResult('draft', 'Nháp thủ công', [], false);
    expect(
      canCopyFormalMinutes({
        isRecorder: true,
        published: null,
        draft: cleanDraft,
        items: [],
        transcriptUnread: 0,
      }),
    ).toBe(true);
    for (const badUnread of [Number.NaN, -1, -0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1]) {
      expect(
        canCopyFormalMinutes({
          isRecorder: true,
          published: null,
          draft: cleanDraft,
          items: [],
          transcriptUnread: badUnread,
        }),
      ).toBe(false);
    }
    // Published minutes remain copyable regardless of unread transcript count.
    expect(
      canCopyFormalMinutes({
        isRecorder: false,
        published: sampleResult('published', 'Đã chia sẻ'),
        draft: null,
        items: [],
        transcriptUnread: Number.NaN,
      }),
    ).toBe(true);
  });

  it('sanitizes clock fields, preserves bilingual keyed section headings, and returns empty string for empty published minutes (#10556)', () => {
    const dirtyClockModel: MinutesModel = {
      published: true,
      newerDraft: false,
      from: {
        time: '09:00\u2028\u202E',
        day: '18\u0085',
        month: '12\u2029',
        year: '2026\uD800',
      },
      to: {
        time: '10:30\nInjected\u200F',
        day: '18',
        month: '12',
        year: '2026',
      },
      recorder: 'Anh Nam',
      attendees: ['Anh Nam'],
      sections: [{ key: null, title: null, text: 'Nội dung hợp lệ.' }],
      conclusions: [],
      actions: [],
    };
    const sanitizedClock = formatFormalMinutesPlainText({
      company: 'Ánh Dương',
      title: 'Họp tuần',
      model: dirtyClockModel,
    });
    expect(sanitizedClock.isWellFormed()).toBe(true);
    expect(sanitizedClock).not.toMatch(/[\u0085\u2028\u2029\u202E\u200F]/);
    expect(sanitizedClock).toContain('Thời gian: Từ 09:00 đến 10:30 Injected, ngày 18 tháng 12 năm 2026\uFFFD');

    // When model.to.time contains only unsafe characters, fall back cleanly to timeStart.
    const emptyToTime = formatFormalMinutesPlainText({
      company: 'Ánh Dương',
      title: 'Họp tuần',
      model: {
        ...dirtyClockModel,
        from: { time: '09:00', day: '18', month: '12', year: '2026' },
        to: { time: '\u202E\t\u0085', day: '18', month: '12', year: '2026' },
      },
    });
    expect(emptyToTime).toContain('Thời gian: Từ 09:00, ngày 18 tháng 12 năm 2026');
    expect(emptyToTime).not.toContain('đến ,');

    // Bilingual mode preserves keyed section headings inside [Bản dịch] (matching original/translated modes).
    const keyedModel: MinutesModel = {
      published: true,
      newerDraft: false,
      from: { time: '09:00', day: '18', month: '12', year: '2026' },
      to: { time: '10:00', day: '18', month: '12', year: '2026' },
      recorder: 'Anh Nam',
      attendees: ['Anh Nam'],
      sections: [
        { key: 'done', title: 'Đã hoàn thành', text: 'Chốt thiết kế.' },
        { key: 'next', title: null, text: 'Triển khai tuần sau.' },
      ],
      conclusions: [],
      actions: [],
    };
    try {
      state.applyMinutesVersionOverride = (model) => ({
        ...model,
        sections: [
          { key: 'done', title: 'Completed\u2028Phase', text: 'Design finalized.' },
          { key: 'next', title: null, text: 'Roll out next week.' },
        ],
      });
      const bilingual = formatFormalMinutesPlainText({
        company: 'Ánh Dương',
        title: 'Họp giao ban',
        model: keyedModel,
        translatedVersion: enVersion,
        displayMode: 'bilingual',
        locale: 'vi',
        sectionTitleOf: (key) => (key === 'next' ? 'Kế hoạch tiếp theo' : key),
      });
      expect(bilingual).toContain('1. Đã hoàn thành\nChốt thiết kế.');
      expect(bilingual).toContain('2. Kế hoạch tiếp theo\nTriển khai tuần sau.');
      expect(bilingual).toContain(
        '[Bản dịch]\n1. Completed Phase\nDesign finalized.\n\n2. Kế hoạch tiếp theo\nRoll out next week.',
      );
    } finally {
      state.applyMinutesVersionOverride = null;
    }

    // Empty published minutes (or only unsafe/whitespace content) returns '' consistently with draft mode.
    const emptyPublished: MinutesModel = {
      published: true,
      newerDraft: false,
      from: { time: '09:00', day: '18', month: '12', year: '2026' },
      to: null,
      recorder: 'Anh Nam',
      attendees: ['Anh Nam'],
      sections: [],
      conclusions: [],
      actions: [],
    };
    expect(
      formatFormalMinutesPlainText({
        company: 'Ánh Dương',
        title: 'Họp trống',
        model: emptyPublished,
      }),
    ).toBe('');

    expect(
      formatFormalMinutesPlainText({
        company: 'Ánh Dương',
        title: 'Họp toàn ký tự ẩn',
        model: {
          ...emptyPublished,
          sections: [{ key: 'done', title: 'Tiến độ', text: '  \u202E\u0085\u2028  ' }],
          conclusions: ['\u200F\t  '],
          actions: [{ title: '\u2029\u202E  ', owner: 'Lan', due: '18/12/2026' }],
        },
      }),
    ).toBe('');
  });
});

describe('Formal Minutes & Post-Meeting Distribution Workbench DOM flows (#9744)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.rpcCalls.length = 0;
    state.chatRecapAnswer = null;
    state.followupWordingResult = null;
    state.applyMinutesVersionOverride = null;
    state.routeParams = { slug: 'cong-ty', id: MEETING_A };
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

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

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
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  function seedMinutesQueries(opts: {
    meetingId?: string;
    isRecorder: boolean;
    results: MeetingResults;
    versions?: MinutesVersion[];
    place?: string | null;
  }) {
    const mid = opts.meetingId ?? MEETING_A;
    state.routeParams = { slug: 'cong-ty', id: mid };
    state.client.setQueryData(['meetings', 'get', mid], {
      id: mid,
      title: 'Họp giao ban tuần',
      startedAt: '2026-12-18T02:00:00.000Z',
      createdAt: '2026-12-18T01:55:00.000Z',
      endedAt: '2026-12-18T03:00:00.000Z',
      updatedAt: '2026-12-18T03:05:00.000Z',
      place: opts.place ?? '',
      recorderUserId: USER_REC,
      readers: [USER_LAN],
      visibility: 'attendees',
      summaryTemplate: 'general',
      minutesTemplate: null,
      isRecorder: opts.isRecorder,
      language: 'vi',
    });
    state.client.setQueryData(['meetings', 'results', 'get', mid], opts.results);
    state.client.setQueryData(['meetings', 'minutesVersion', 'get', mid], {
      meetingId: mid,
      from: 'vi',
      versions: opts.versions ?? [],
    });
    state.client.setQueryData(['org', 'get'], {
      name: 'Công ty TNHH Ánh Dương',
      role: opts.isRecorder ? 'owner' : 'member',
      members: [
        { userId: USER_REC, displayName: 'Anh Nam', email: 'nam@example.test' },
        { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.test' },
      ],
    });
  }

  it('lets non-recorder readers 1-click copy published minutes in original/bilingual mode with edited place and cleans up timer on unmount', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    seedMinutesQueries({
      isRecorder: false,
      results: sampleResults({ isRecorder: false }),
      versions: [enVersion],
      place: 'Phòng họp cũ',
    });

    const { container, render, root } = mount(<MeetingMinutesPage />, 'vi');
    await render();

    // Non-recorder does not see Quick Share trigger, but DOES see 1-click Copy minutes.
    expect(container.querySelector('[data-testid="meeting-quick-share-trigger"]')).toBeNull();
    const copyBtn = container.querySelector('[data-testid="minutes-copy-btn"]');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    expect(state.rpcCalls).toEqual([]);

    // Edit place and switch to bilingual mode.
    const placeInput = container.querySelector('#minutes-place');
    expect(placeInput).not.toBeNull();
    await act(async () => {
      setFieldValue(placeInput!, 'Phòng họp tầng 5');
    });
    const bilingualBtn = container.querySelector('[data-testid="minutes-view-bilingual"]');
    await act(async () => {
      clickNode(bilingualBtn);
    });
    expect(bilingualBtn?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copiedText).toContain('Địa điểm: Phòng họp tầng 5');
    expect(copiedText).toContain('Thống nhất phạm vi triển khai Q1.');
    expect(copiedText).toContain('Aligned on Q1 rollout scope.');
    expect(copiedText).toContain('Chị Lan');
    expect(copiedText).not.toContain(USER_LAN);

    const status = container.querySelector('[data-testid="minutes-copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toContain(viMessages.meetings.minutes.copied);

    // Unmount before 2.5s auto-reset timer fires: no errors.
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
  });

  it('blocks formal minutes copy for unreviewed AI-tainted drafts and hides it for readers on draft-only meetings', async () => {
    seedMinutesQueries({
      isRecorder: true,
      results: sampleResults({
        published: null,
        draft: sampleResult('draft', 'Vy nháp chưa đọc', [], true),
        items: [],
      }),
    });
    const { container, render } = mount(<MeetingMinutesPage />, 'vi');
    await render();
    expect(container.querySelector('[data-testid="minutes-copy-btn"]')).toBeNull();

    // Non-recorder on manual unpublished draft: still hidden.
    seedMinutesQueries({
      meetingId: MEETING_B,
      isRecorder: false,
      results: sampleResults({
        meetingId: MEETING_B,
        isRecorder: false,
        published: null,
        draft: sampleResult('draft', 'Nháp thủ công', [], false),
        items: [],
      }),
    });
    await render(<MeetingMinutesPage />);
    expect(container.querySelector('[data-testid="minutes-copy-btn"]')).toBeNull();
  });

  it('supports editable MeetingChatRecap with live line/char count, reset, Vy tainted badge, and meetingId reset', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const recapStatus: ChatRecapStatus = {
      meetingId: MEETING_A,
      ready: true,
      notReadyReason: null,
      lines: ['• Chốt ngân sách Q1.', '• Gửi báo giá (Lan, 18/12/2026)'],
      shortLines: ['• Chốt ngân sách Q1.'],
      total: 2,
      available: true,
      reason: null,
      estimate: { inputTokens: 1500, outputTokens: 300, cost: null },
    };
    state.client.setQueryData(['meetings', 'chatRecap', 'status', MEETING_A], recapStatus);
    state.client.setQueryData(['meetings', 'chatRecap', 'status', MEETING_B], {
      ...recapStatus,
      meetingId: MEETING_B,
      lines: ['• Cuộc họp B'],
      shortLines: ['• Cuộc họp B'],
      total: 1,
    });

    const { container, render } = mount(<MeetingChatRecap meetingId={MEETING_A} />, 'vi');
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="chat-recap-open"]'));
    });

    const editor = container.querySelector('[data-testid="chat-recap-lines"]');
    expect(editor?.tagName).toBe('TEXTAREA');
    expect(fieldValue(editor)).toContain('• Chốt ngân sách Q1.');
    expect(container.querySelector('[data-testid="chat-recap-stats"]')?.textContent).toContain('2 dòng');
    expect(container.querySelector('[data-testid="chat-recap-reset"]')).toBeNull();

    // Edit text manually: shows Edited badge + Reset button and copies edited text.
    await act(async () => {
      setFieldValue(editor!, '• Đã sửa tay dòng 1');
    });
    expect(container.querySelector('[data-testid="chat-recap-edited-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-recap-stats"]')?.textContent).toContain('1 dòng');
    expect(container.querySelector('[data-testid="chat-recap-reset"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="chat-recap-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledWith('• Đã sửa tay dòng 1');
    expect(container.querySelector('[data-testid="chat-recap-copied-status"]')).not.toBeNull();

    // Reset restores generated list.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="chat-recap-reset"]'));
    });
    expect(fieldValue(container.querySelector('[data-testid="chat-recap-lines"]'))).toContain('• Chốt ngân sách Q1.');
    expect(container.querySelector('[data-testid="chat-recap-reset"]')).toBeNull();

    // Opt-in Vy write populates textarea and badges tainted.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="chat-recap-ask"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="chat-recap-tainted-badge"]')).not.toBeNull();
    expect(fieldValue(container.querySelector('[data-testid="chat-recap-lines"]'))).toContain('Vy viết lại');

    // Switching meetingId resets dialog and local state cleanly.
    await render(<MeetingChatRecap meetingId={MEETING_B} />);
    expect(container.querySelector('[data-testid="chat-recap-lines"]')).toBeNull();
  });

  it('toggles Concise Chat Recap vs Full Minutes in MeetingQuickShareSheet and cleans up timer on unmount', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    state.client.setQueryData(['org', 'get'], {
      role: 'owner',
      members: [{ userId: USER_LAN, displayName: 'Nguyễn Thị Lan', email: 'lan@example.test' }],
    });

    const { container, render, root } = mount(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId={MEETING_A}
        slug="cong-ty"
        title="Họp giao ban Q1"
        language="vi"
        results={sampleResults()}
        initialTab="zalo"
      />,
      'vi',
    );
    await render();

    const toggleGroup = container.querySelector('[data-testid="quick-share-copy-format-switch"]');
    expect(toggleGroup?.getAttribute('role')).toBe('group');
    const fullBtn = container.querySelector('[data-testid="quick-share-copy-format-full"]');
    const conciseBtn = container.querySelector('[data-testid="quick-share-copy-format-concise"]');
    expect(fullBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(conciseBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(conciseBtn?.className).toContain('max-md:min-h-11');

    // Switch to concise Zalo recap.
    await act(async () => {
      clickNode(conciseBtn);
    });
    expect(container.querySelector('[data-testid="quick-share-copy-format-concise"]')?.getAttribute('aria-pressed')).toBe('true');
    const preview = container.querySelector('[data-testid="quick-share-copy-preview"]');
    expect(preview?.value).toContain('• Chốt gói pilot 3 tháng');
    expect(preview?.value).toContain('• Gửi báo giá gói chuẩn (Nguyễn Thị Lan, 18/12/2026)');
    expect(preview?.value).not.toContain('Tóm tắt:\n');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="quick-share-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toContain(
      viMessages.meetings.quickShare.copiedRecap,
    );

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
  });

  it('copies Follow-up Email Subject + Body fallback even when sendsLeft is 0 and blocks unreviewed Vy text until reviewed', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const draft: FollowupDraft = {
      meetingId: MEETING_A,
      lang: 'vi',
      org: 'Công ty Ánh Dương',
      factsKey: 'fk-1',
      facts: {
        summary: 'Thống nhất lịch go-live.',
        decisions: ['Chốt ngày 20/12'],
        items: [{ title: 'Gửi hợp đồng', who: 'Lan', when: 'Thứ Sáu' }],
      },
      words: {
        subject: 'Tóm tắt họp 18/12/2026',
        greeting: 'Xin chào anh chị,',
        lead: 'Cảm ơn mọi người đã tham gia.',
        closing: 'Trân trọng.',
      },
      recipients: [],
      sendsLeft: 0,
    };

    const { container, render, root } = mount(<FollowupForm draft={draft} onSent={() => undefined} />, 'vi');
    await render();

    // Send is disabled (sendsLeft === 0, 0 recipients), but Copy email text works!
    const sendBtn = container.querySelector('[data-testid="followup-send"]');
    const copyBtn = container.querySelector('[data-testid="followup-copy-email"]');
    expect(sendBtn?.disabled).toBe(true);
    expect(copyBtn?.disabled).toBe(false);
    expect(copyBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain('Tiêu đề: Tóm tắt họp 18/12/2026');
    expect(copied).toContain('Xin chào anh chị,');
    expect(copied).toContain('Thống nhất lịch go-live.');
    expect(copied).toContain('Trân trọng.');
    expect(container.querySelector('[data-testid="followup-copy-status"]')?.getAttribute('aria-live')).toBe('polite');
    expect(container.querySelector('[data-testid="followup-copy-status"]')?.textContent).toContain(
      viMessages.meetings.followup.emailCopied,
    );

    // Ask Vy to rewrite wording: copy button is blocked until human ticks "I have read it".
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-wording"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="followup-copy-email"]')?.disabled).toBe(true);

    // Tick "I have read it": copy button re-enables and copies Vy's reviewed wording.
    const reviewCheckbox = container
      .querySelector('[data-testid="followup-review"]')
      ?.querySelector('[role="checkbox"]');
    await act(async () => {
      clickNode(reviewCheckbox);
    });
    expect(container.querySelector('[data-testid="followup-copy-email"]')?.disabled).toBe(false);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-copy-email"]'));
      await flushMicrotasks();
    });
    expect((writeText.mock.calls[1] as unknown as [string])[0]).toContain('Vy viết lời mở đầu mới.');

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
  });

  it('announces Next-Meeting copy via aria-live, auto-resets timer, and cleans up on unmount', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const nextStatus: NextMeetingStatus = {
      meetingId: MEETING_A,
      candidates: [{ day: '2026-12-22', itemTitle: 'Họp lại khách A', added: false }],
      suggestions: [],
      startMinute: 540,
      lengthMinutes: 60,
      title: 'Họp tiếp: Giao ban tuần',
      agenda: ['Chốt báo giá'],
    };
    state.client.setQueryData(['meetings', 'next', 'status', MEETING_A], nextStatus);

    const { container, render, root } = mount(<MeetingNextMeeting meetingId={MEETING_A} />, 'vi');
    await render();

    const copyBtn = container.querySelector('[data-testid="next-copy"]');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const live = container.querySelector('[data-testid="next-state"]');
    expect(live?.getAttribute('role')).toBe('status');
    expect(live?.getAttribute('aria-live')).toBe('polite');
    expect(live?.textContent).toContain(viMessages.meetings.next.copied);

    // Timer resets notice after 2.5s.
    await act(async () => {
      vi.advanceTimersByTime(2600);
    });
    expect(container.querySelector('[data-testid="next-state"]')?.textContent).not.toContain(
      viMessages.meetings.next.copied,
    );

    // Click again then unmount before timer expires.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="next-copy"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
  });

  it('maintains deep bilingual parity between vi.ts and en.ts with zero em dashes', () => {
    const sections = ['minutes', 'chatRecap', 'quickShare', 'followup', 'next'] as const;
    for (const sec of sections) {
      const viObj = viMessages.meetings[sec] as Record<string, unknown>;
      const enObj = en.meetings[sec] as Record<string, unknown>;
      expect(Object.keys(viObj).sort()).toEqual(Object.keys(enObj).sort());
      for (const val of [...Object.values(viObj), ...Object.values(enObj)]) {
        if (typeof val === 'string') {
          expect(val).not.toContain('\u2014');
        }
      }
    }
  });
});
