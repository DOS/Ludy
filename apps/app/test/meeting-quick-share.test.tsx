// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Unified Quick-Send Minutes Hub (#8747): deterministic plain-text formatter,
// recorder/tainted gating, and accessible sheet rendering with zero duplicate DOM IDs.
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ActionItemView, MeetingResults } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { formatMinutesPlainText } from '../src/lib/minutes-copy.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'] }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <a {...rest}>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'cong-ty' }),
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({
      children,
      closeLabel,
      side = 'right',
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      side?: string;
      [k: string]: unknown;
    }) => h('section', { role: 'dialog', 'data-slot': 'sheet-content', 'data-side': side, 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('header', { 'data-slot': 'sheet-header', className }, children),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('h2', { 'data-slot': 'sheet-title', className }, children),
    SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('p', { 'data-slot': 'sheet-description', className }, children),
    SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('div', { 'data-slot': 'sheet-body', className }, children),
    SheetFooter: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('footer', { 'data-slot': 'sheet-footer', className }, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<string>('');
  return {
    Tabs: ({ value, children, className }: { value?: string; children?: ReactNode; className?: string }) =>
      h(TabsCtx.Provider, { value: value ?? '' }, h('div', { 'data-slot': 'tabs', className }, children)),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const active = useContext(TabsCtx) === value;
      return h('button', { type: 'button', role: 'tab', 'aria-selected': active, 'data-slot': 'tabs-trigger', ...rest }, children);
    },
    TabsContent: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const active = useContext(TabsCtx) === value;
      return active ? h('div', { role: 'tabpanel', 'data-slot': 'tabs-content', ...rest }, children) : null;
    },
  };
});

const { canQuickShareMinutes, MeetingQuickShareSheet, MeetingQuickShareTrigger, minutesCopyItems } = await import(
  '../src/components/meeting-quick-share.tsx'
);

const sampleItem = (over: Partial<ActionItemView> = {}): ActionItemView => ({
  id: 'item-1',
  stage: 'published',
  status: 'accepted',
  title: 'Gửi báo giá bản mới',
  who: 'Lan',
  whoUserId: null,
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
  meetingId: 'mtg-1',
  isRecorder: true,
  published: sampleResult('published', 'Đã thống nhất phạm vi triển khai quý 1.'),
  draft: null,
  items: [sampleItem()],
  transcriptDraft: 0,
  transcriptUnread: 0,
  transcriptUnreadKey: '',
  ...over,
});

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('formatMinutesPlainText (#8747)', () => {
  it('formats Vietnamese published minutes deterministically with owner and dd/mm/yyyy due date', () => {
    const text = formatMinutesPlainText({
      title: 'Họp triển khai khách hàng A',
      language: 'vi',
      published: true,
      summary: 'Thống nhất lịch bàn giao.',
      decisions: ['Chốt ngày go-live 20/12', 'Dùng gói chuẩn'],
      items: [
        { title: 'Gửi hợp đồng', who: 'Lan', whenDate: '2026-12-18' },
        { title: 'Chuẩn bị dữ liệu mẫu', when: 'Tuần sau' },
      ],
    });
    expect(text).toContain('Họp triển khai khách hàng A');
    expect(text).not.toContain('(Bản nháp)');
    expect(text).toContain('Tóm tắt:\nThống nhất lịch bàn giao.');
    expect(text).toContain('Quyết định:\n1. Chốt ngày go-live 20/12\n2. Dùng gói chuẩn');
    expect(text).toContain('Việc cần làm:\n1. Gửi hợp đồng (Lan · Hạn: 18/12/2026)\n2. Chuẩn bị dữ liệu mẫu (Hạn: Tuần sau)');
  });

  it('formats English draft minutes with (Draft) tag and omits empty sections', () => {
    const text = formatMinutesPlainText({
      title: 'Weekly sync',
      language: 'en',
      published: false,
      summary: 'Reviewed Q1 roadmap.',
      decisions: ['  '],
      items: [{ title: 'Share deck', who: 'Minh', whenDate: '2026-12-20' }],
    });
    expect(text).toContain('Weekly sync (Draft)');
    expect(text).toContain('Summary:\nReviewed Q1 roadmap.');
    expect(text).not.toContain('Decisions:');
    expect(text).toContain('Action items:\n1. Share deck (Minh · Due: 2026-12-20)');
  });
});

describe('canQuickShareMinutes gating (#8747)', () => {
  it('allows only the recorder when published results or a reviewed draft exist', () => {
    const published = sampleResults();
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: published.published,
        draft: published.draft,
        items: published.items,
        transcriptUnread: 0,
      }),
    ).toBe(true);
    expect(
      canQuickShareMinutes({
        isRecorder: false,
        published: published.published,
        draft: published.draft,
        items: published.items,
        transcriptUnread: 0,
      }),
    ).toBe(false);

    // Unread AI draft is blocked until reviewed.
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: null,
        draft: sampleResult('draft', 'Vy draft', [], true),
        items: [],
        transcriptUnread: 0,
      }),
    ).toBe(false);

    // Reviewed/manual draft is allowed for the recorder.
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: null,
        draft: sampleResult('draft', 'Manual draft', [], false),
        items: [],
        transcriptUnread: 0,
      }),
    ).toBe(true);
  });
});

describe('MeetingQuickShareTrigger & Sheet (#8747)', () => {
  it('renders trigger button for recorder and hides it for non-recorders', () => {
    const recorderHtml = renderWithIntl(
      <MeetingQuickShareTrigger
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        isRecorder
        results={sampleResults()}
      />,
    );
    expect(recorderHtml).toContain('data-testid="meeting-quick-share-trigger"');
    expect(recorderHtml).toContain('Gửi biên bản');

    const viewerHtml = renderWithIntl(
      <MeetingQuickShareTrigger
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        isRecorder={false}
        results={sampleResults()}
      />,
    );
    expect(viewerHtml).toBe('');
  });

  it('renders unpublished link notice on the Link tab when minutes are still in draft', () => {
    const draftOnly = sampleResults({
      published: null,
      draft: sampleResult('draft', 'Bản nháp', [], false),
      items: [],
    });
    const html = renderWithIntl(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        results={draftOnly}
        initialTab="link"
      />,
    );
    expect(html).toContain('Cần xuất bản biên bản trước');
  });

  it('renders deterministic Copy-as-Text preview with owners, due dates, and unique prefixed IDs on the Zalo & Copy tab', () => {
    const html = renderWithIntl(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="zalo"
      />,
    );
    expect(html).toContain('id="quick-share-copy-preview"');
    expect(html).toContain('Đã thống nhất phạm vi triển khai quý 1.');
    expect(html).toContain('Lan · Hạn: 18/12/2026');
    expect(html).toContain('Sao chép biên bản');
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// #8815: an item assigned to an org member is copied with the member's name as the org knows it, and the free-text `who` of the minutes only when there is no member to name.
describe('the owner named in the copied text (#8815)', () => {
  const USER_LAN = '11111111-1111-4111-8111-111111111111';
  const USER_NAM = '22222222-2222-4222-8222-222222222222';
  const members = [
    { userId: USER_LAN, displayName: 'Nguyễn Thị Lan', email: 'lan@example.test' },
    { userId: USER_NAM, displayName: null, email: 'nam@example.test' },
  ];

  it('names the assigned member from the org members, the email when the member has no name, and the free text when the member is unknown or there is none', () => {
    const copy = minutesCopyItems(
      [
        sampleItem({ id: 'a', who: 'chị Lan', whoUserId: USER_LAN }),
        sampleItem({ id: 'b', who: 'Nam', whoUserId: USER_NAM }),
        // A member who left the org: the words of the minutes stay.
        sampleItem({ id: 'c', who: 'Hoa', whoUserId: '33333333-3333-4333-8333-333333333333' }),
        // No member assigned: the words of the minutes.
        sampleItem({ id: 'd', who: 'Minh', whoUserId: null }),
      ],
      members,
    );
    expect(copy.map((i) => i.who)).toEqual(['Nguyễn Thị Lan', 'nam@example.test', 'Hoa', 'Minh']);
    // Without the members (not loaded yet) everything falls back to the words of the minutes.
    expect(minutesCopyItems([sampleItem({ who: 'chị Lan', whoUserId: USER_LAN })], []).map((i) => i.who)).toEqual(['chị Lan']);
  });

  it('writes the member\'s name into the Copy-as-Text preview once the org members are read', () => {
    client.current.setQueryData(['org', 'get'], { role: 'owner', members });
    const html = renderWithIntl(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        results={sampleResults({ items: [sampleItem({ who: 'chị Lan', whoUserId: USER_LAN })] })}
        initialTab="zalo"
      />,
    );
    expect(html).toContain('Nguyễn Thị Lan · Hạn: 18/12/2026');
    expect(html).not.toContain('chị Lan · Hạn');
    client.current.clear();
  });
});
