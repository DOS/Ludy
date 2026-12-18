// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for Meeting Detail Action-Items Triage,
// Progress Strip & Reader/Recorder 1-Click Copy Workbench (#9707).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday, type ActionItemView, type MeetingResults as Results } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  ACTION_ITEM_TRIAGE_BUCKETS,
  buildResultsMinutesPlainText,
  filterActionItems,
  formatActionChecklistPlainText,
  isActionItemAssigned,
  isActionItemMine,
  isActionItemOverdue,
  isActionItemPending,
  matchesActionItemBucket,
  resolveActionItemAssignee,
  selectCopyableChecklistItems,
  summarizeActionItems,
} from '../src/lib/meeting-results-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID_1 = '00000000-0000-4000-8000-000000009707';
const MEETING_ID_2 = '00000000-0000-4000-8000-000000009708';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const READER_LAN = '22222222-2222-4222-8222-222222222222';
const READER_NAM = '33333333-3333-4333-8333-333333333333';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  rpcCalls: [] as string[],
  editCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  state.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: () => new Promise(() => undefined),
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            state.rpcCalls.push(route);
            if (route === 'meetings.actionItems.edit') {
              state.editCalls.push(input ?? {});
              return { itemId: String(input?.itemId ?? '') };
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
    clientForOrg: () => node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: vi.fn(async () => ({ blob: async () => new Blob([]) })),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
    setCurrentOrg: vi.fn(),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'], aiEnabled: false }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme', id: MEETING_ID_1 }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingResults } = await import('../src/components/meeting-results.tsx');
const { ResultsCopyButton } = await import('../src/components/meeting-results-triage-bar.tsx');

const ORG_MEMBERS = [
  { userId: RECORDER_ID, displayName: 'Chủ tọa Minh', email: 'minh@example.com' },
  { userId: READER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' },
  { userId: READER_NAM, displayName: null, email: 'nam@example.com' },
] as const;

const makeItem = (id: string, over: Partial<ActionItemView> = {}): ActionItemView => ({
  id,
  updatedAt: '2026-12-16T08:00:00.000Z',
  stage: 'published',
  status: 'suggested',
  title: 'Gửi báo giá cho khách A',
  who: 'Lan',
  whoUserId: READER_LAN,
  when: 'Thứ Sáu',
  whenDate: '2099-12-20',
  transcriptSeconds: 90,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: false,
  suggestion: null,
  ...over,
});

const makeResultView = (
  stage: 'draft' | 'published',
  summary: string,
  decisions: string[] = ['Chốt giá gói chuẩn'],
  tainted = false,
): NonNullable<Results['published']> => ({
  id: `res-${stage}`,
  updatedAt: '2026-12-16T08:00:00.000Z',
  feature: 'manual',
  stage,
  summary,
  decisions,
  tainted,
});

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function seedMeetingResults({
  meetingId = MEETING_ID_1,
  viewerUserId = READER_LAN,
  isRecorder = false,
  published = makeResultView('published', 'Thống nhất lịch giao hàng tuần sau.', ['Chốt hợp đồng mẫu']),
  draft = null,
  items = [],
  role = 'member',
}: {
  meetingId?: string;
  viewerUserId?: string;
  isRecorder?: boolean;
  published?: Results['published'];
  draft?: Results['draft'];
  items?: ActionItemView[];
  role?: 'owner' | 'admin' | 'member' | 'viewer';
}) {
  state.client.setQueryData(['me', 'get'], { userId: viewerUserId });
  state.client.setQueryData(['org', 'get'], {
    role,
    name: 'Acme',
    members: ORG_MEMBERS.map((m) => ({ ...m, role: 'member' })),
  });
  state.client.setQueryData(['chart', 'get'], { positions: [] });
  state.client.setQueryData(['meetings', 'results', 'summaryStatus', { meetingId }], {
    meetingId,
    enabled: false,
  });
  state.client.setQueryData(['meetings', 'results', 'get', { meetingId }], {
    meetingId,
    isRecorder,
    draft,
    published,
    items,
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  } satisfies Results);
}

describe('meeting-results-workbench pure helpers (#9707)', () => {
  it('classifies buckets, computes live counts/progress, and respects the Vietnam today overdue boundary', () => {
    const today = '2026-12-18';
    const items: ActionItemView[] = [
      makeItem('i1', { status: 'suggested', whoUserId: READER_LAN, whenDate: '2026-12-17' }), // pending, mine, overdue
      makeItem('i2', { status: 'suggested', whoUserId: READER_NAM, whenDate: '2026-12-18' }), // pending, due today -> NOT overdue
      makeItem('i3', { status: 'accepted', whoUserId: READER_LAN, whenDate: '2026-12-10', taskId: 't1' }), // assigned, mine, overdue
      makeItem('i4', { status: 'accepted', whoUserId: null, whenDate: '2026-12-25', taskId: 't2' }), // assigned, future
      makeItem('i5', { status: 'dismissed', whoUserId: READER_LAN, whenDate: '2026-12-01' }), // dismissed -> NOT mine/overdue/pending/assigned
    ];

    expect(isActionItemPending(items[0]!)).toBe(true);
    expect(isActionItemAssigned(items[2]!)).toBe(true);
    expect(isActionItemMine(items[0]!, READER_LAN)).toBe(true);
    expect(isActionItemMine(items[4]!, READER_LAN)).toBe(false);
    expect(isActionItemMine(items[0]!, null)).toBe(false);
    expect(isActionItemOverdue(items[0]!, today)).toBe(true);
    expect(isActionItemOverdue(items[1]!, today)).toBe(false);
    expect(isActionItemOverdue(items[2]!, today)).toBe(true);
    expect(isActionItemOverdue(items[4]!, today)).toBe(false);
    expect(isActionItemOverdue(makeItem('bad-date', { whenDate: 'not-a-date' }), today)).toBe(false);

    expect(summarizeActionItems(items, READER_LAN, today)).toEqual({
      all: 5,
      pending: 2,
      mine: 2,
      overdue: 2,
      assigned: 2,
      dismissed: 1,
      active: 4,
      assignedPercent: 50,
    });

    // Edge cases: empty list and all-dismissed list.
    expect(summarizeActionItems([], READER_LAN, today).assignedPercent).toBe(0);
    expect(summarizeActionItems([items[4]!], READER_LAN, today)).toEqual({
      all: 1,
      pending: 0,
      mine: 0,
      overdue: 0,
      assigned: 0,
      dismissed: 1,
      active: 0,
      assignedPercent: 100,
    });

    // Verify default vietnamToday() uses UTC+7 (2026-12-17T18:00:00Z is 2026-12-18 01:00 VN time).
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-17T18:00:00.000Z'));
      expect(vietnamToday()).toBe('2026-12-18');
      expect(matchesActionItemBucket(makeItem('vn-yest', { whenDate: '2026-12-17' }), 'overdue', null)).toBe(true);
      expect(matchesActionItemBucket(makeItem('vn-today', { whenDate: '2026-12-18' }), 'overdue', null)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces the active-edit retention guard when filtering buckets', () => {
    const today = '2026-12-18';
    const pendingItem = makeItem('i-pending', { status: 'suggested', whoUserId: READER_NAM, whenDate: '2026-12-25' });
    const assignedItem = makeItem('i-assigned', { status: 'accepted', whoUserId: READER_LAN, whenDate: '2026-12-25', taskId: 't1' });
    const items = [pendingItem, assignedItem];

    // Zero-allocation fast path when bucket is 'all'.
    expect(filterActionItems(items, { bucket: 'all', currentUserId: READER_LAN, today })).toBe(items);

    // Without active edit, 'assigned' excludes pendingItem.
    expect(
      filterActionItems(items, { bucket: 'assigned', currentUserId: READER_LAN, today }).map((i) => i.id),
    ).toEqual(['i-assigned']);

    // While pendingItem is in editingItemIds, it stays visible even under 'assigned' or 'overdue'.
    const editing = new Set(['i-pending']);
    expect(
      filterActionItems(items, {
        bucket: 'assigned',
        currentUserId: READER_LAN,
        editingItemIds: editing,
        today,
      }).map((i) => i.id),
    ).toEqual(['i-pending', 'i-assigned']);
    expect(
      filterActionItems(items, {
        bucket: 'overdue',
        currentUserId: READER_LAN,
        editingItemIds: editing,
        today,
      }).map((i) => i.id),
    ).toEqual(['i-pending']);
  });

  it('formats plain-text checklists cleanly in Vietnamese and English without leaking UUIDs or em dashes', () => {
    const items: ActionItemView[] = [
      makeItem('c1', { title: 'Gửi báo giá\ncho khách A', who: 'Lan', whoUserId: READER_LAN, whenDate: '2026-12-18' }),
      makeItem('c2', { title: 'Chốt hợp đồng', who: '', whoUserId: READER_NAM, when: 'Tuần sau', whenDate: null }),
      makeItem('c3', { title: 'Chuẩn bị slide', who: '', whoUserId: null, when: '', whenDate: '2026-12-20' }),
      makeItem('c4', { title: 'Gọi xác nhận', who: 'Hùng', whoUserId: null, when: '', whenDate: null }),
      makeItem('c5', { title: 'Việc không chi tiết', who: '', whoUserId: null, when: '', whenDate: null }),
      makeItem('c6', { title: 'Việc đã bỏ qua', status: 'dismissed', who: 'Lan', whoUserId: READER_LAN, whenDate: '2026-12-18' }),
      makeItem('c7', { title: '   ', who: 'Lan', whoUserId: READER_LAN, whenDate: '2026-12-18' }),
    ];

    const viText = formatActionChecklistPlainText(items, { language: 'vi', members: ORG_MEMBERS });
    expect(viText).toBe(
      [
        '- [ ] Gửi báo giá cho khách A (Chị Lan · Hạn 18/12/2026)',
        '- [ ] Chốt hợp đồng (nam@example.com · Hạn Tuần sau)',
        '- [ ] Chuẩn bị slide (Hạn 20/12/2026)',
        '- [ ] Gọi xác nhận (Hùng)',
        '- [ ] Việc không chi tiết',
      ].join('\n'),
    );
    expect(viText).not.toContain(READER_LAN);
    expect(viText).not.toContain(READER_NAM);
    expect(viText).not.toContain('\u2014');

    const enText = formatActionChecklistPlainText([items[0]!, items[2]!], { language: 'en', members: ORG_MEMBERS });
    expect(enText).toBe(
      [
        '- [ ] Gửi báo giá cho khách A (Chị Lan · Due 2026-12-18)',
        '- [ ] Chuẩn bị slide (Due 2026-12-20)',
      ].join('\n'),
    );

    // Unknown member falls back to spoken name or empty string, never UUID.
    expect(
      resolveActionItemAssignee(
        { who: 'Anh Sơn', whoUserId: '99999999-9999-4999-8999-999999999999' },
        ORG_MEMBERS,
      ),
    ).toBe('Anh Sơn');
    expect(
      resolveActionItemAssignee(
        { who: '  ', whoUserId: '99999999-9999-4999-8999-999999999999' },
        ORG_MEMBERS,
      ),
    ).toBe('');

    // Unreviewed AI-tainted draft items and non-recorder draft items are excluded from checklist copy.
    const taintedDraft = makeItem('t1', { stage: 'draft', tainted: true, title: 'Vy đề xuất chưa duyệt' });
    const reviewedDraft = makeItem('r1', { stage: 'draft', tainted: false, title: 'Việc nháp đã duyệt' });
    expect(selectCopyableChecklistItems([taintedDraft, reviewedDraft], { isRecorder: true }).map((i) => i.id)).toEqual([
      'r1',
    ]);
    expect(selectCopyableChecklistItems([taintedDraft, reviewedDraft], { isRecorder: false })).toEqual([]);
    expect(
      formatActionChecklistPlainText([taintedDraft, reviewedDraft], { language: 'vi', isRecorder: true, members: ORG_MEMBERS }),
    ).toBe('- [ ] Việc nháp đã duyệt (Chị Lan · Hạn 20/12/2099)');
    expect(
      formatActionChecklistPlainText([taintedDraft], { language: 'vi', isRecorder: true, members: ORG_MEMBERS }),
    ).toBe('');
  });

  it('builds minutes plain text for both published readers and recorders while gating unreviewed AI drafts', () => {
    const pub = makeResultView('published', 'Đã thống nhất lịch bàn giao.', ['Chốt go-live 20/12']);
    const pubItem = makeItem('p1', { stage: 'published', title: 'Gửi hợp đồng', whoUserId: READER_LAN, whenDate: '2026-12-18' });

    // Non-recorder reader gets published minutes with member name resolved.
    const readerMinutes = buildResultsMinutesPlainText({
      title: 'Họp triển khai khách A',
      language: 'vi',
      isRecorder: false,
      published: pub,
      draft: makeResultView('draft', 'Bí mật bản nháp', []),
      items: [pubItem],
      members: ORG_MEMBERS,
    });
    expect(readerMinutes).toContain('Họp triển khai khách A');
    expect(readerMinutes).not.toContain('(Bản nháp)');
    expect(readerMinutes).not.toContain('Bí mật bản nháp');
    expect(readerMinutes).toContain('1. Gửi hợp đồng (Chị Lan · Hạn: 18/12/2026)');

    // Non-recorder reader gets empty string when nothing is published.
    expect(
      buildResultsMinutesPlainText({
        title: 'Họp nháp',
        language: 'vi',
        isRecorder: false,
        published: null,
        draft: makeResultView('draft', 'Bản nháp riêng'),
        items: [makeItem('d1', { stage: 'draft' })],
        members: ORG_MEMBERS,
      }),
    ).toBe('');

    // Recorder gets reviewed/manual draft minutes tagged (Bản nháp).
    const recorderDraft = buildResultsMinutesPlainText({
      title: 'Họp tuần',
      language: 'vi',
      isRecorder: true,
      published: null,
      draft: makeResultView('draft', 'Ghi chú nháp', ['Giữ kế hoạch']),
      items: [makeItem('d1', { stage: 'draft', title: 'Tổng hợp số liệu', whoUserId: READER_LAN, whenDate: '2026-12-19' })],
      members: ORG_MEMBERS,
    });
    expect(recorderDraft).toContain('Họp tuần (Bản nháp)');
    expect(recorderDraft).toContain('1. Tổng hợp số liệu (Chị Lan · Hạn: 19/12/2026)');

    // Recorder with unreviewed AI-tainted draft cannot copy until reviewed.
    expect(
      buildResultsMinutesPlainText({
        title: 'Họp tuần',
        language: 'vi',
        isRecorder: true,
        published: null,
        draft: makeResultView('draft', 'Vy viết', [], true),
        items: [],
        members: ORG_MEMBERS,
      }),
    ).toBe('');

    // Empty draft with only title or blank-title items returns empty string.
    expect(
      buildResultsMinutesPlainText({
        title: 'Họp trống',
        language: 'vi',
        isRecorder: true,
        published: null,
        draft: null,
        items: [makeItem('blank', { stage: 'draft', title: '   ' })],
        members: ORG_MEMBERS,
      }),
    ).toBe('');
  });
});

describe('MeetingResults triage workbench & reader/recorder copy DOM flows (#9707)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.rpcCalls.length = 0;
    state.editCalls.length = 0;
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    // Teardown scoped DOM before restoring real timers so fake rAF stubs are never leaked.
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

  it('renders progress strip, live triage pill counts, empty-filter reset, and reader 1-click minutes & checklist copy with zero extra RPCs', async () => {
    const written = mockClipboard();
    const todayStr = vietnamToday();
    const items: ActionItemView[] = [
      makeItem('a1', {
        status: 'suggested',
        title: 'Gửi báo giá gấp',
        who: 'Lan',
        whoUserId: READER_LAN,
        whenDate: '2020-01-15',
      }),
      makeItem('a2', {
        status: 'suggested',
        title: 'Gọi khách xác nhận hôm nay',
        who: 'Nam',
        whoUserId: READER_NAM,
        whenDate: todayStr,
      }),
      makeItem('a3', {
        status: 'accepted',
        title: 'Ký biên bản nghiệm thu',
        who: 'Lan',
        whoUserId: READER_LAN,
        whenDate: '2099-12-31',
        taskId: 'task-3',
      }),
    ];

    seedMeetingResults({
      meetingId: MEETING_ID_1,
      viewerUserId: READER_LAN,
      isRecorder: false,
      published: makeResultView('published', 'Chốt kế hoạch triển khai Q1.', ['Dùng gói chuẩn']),
      items,
    });

    const { container, render } = mount(
      <MeetingResults
        meetingId={MEETING_ID_1}
        slug="acme"
        readers={[READER_LAN, READER_NAM]}
        title="Họp triển khai khách A"
        language="vi"
      />,
      'vi',
    );
    await render();

    // Progress bar & accessible triage group.
    const progressBar = container.querySelector('[data-testid="action-items-progress-bar"]');
    expect(progressBar?.getAttribute('role')).toBe('progressbar');
    expect(progressBar?.getAttribute('aria-valuenow')).toBe('33');
    expect(container.querySelector('[data-testid="action-items-progress-text"]')?.textContent).toBe(
      'Tiến độ giao việc: 1/3 việc đã giao',
    );
    expect(container.querySelector('[data-testid="action-items-progress-overdue"]')?.textContent).toBe('1 quá hạn');

    const group = container.querySelector('[data-testid="action-items-triage-filters"]');
    expect(group?.getAttribute('role')).toBe('group');
    expect(group?.getAttribute('aria-label')).toBe(viMessages.meetings.results.triage.filterGroupLabel);

    for (const bucket of ACTION_ITEM_TRIAGE_BUCKETS) {
      const pill = container.querySelector(`[data-testid="action-items-filter-${bucket}"]`);
      expect(pill).not.toBeNull();
      expect(pill?.className).toContain('max-md:min-h-11');
      expect(pill?.getAttribute('aria-pressed')).toBe(bucket === 'all' ? 'true' : 'false');
    }

    expect(container.querySelector('[data-testid="action-items-filter-all"]')?.textContent).toBe('Tất cả (3)');
    expect(container.querySelector('[data-testid="action-items-filter-pending"]')?.textContent).toBe('Chờ giao việc (2)');
    expect(container.querySelector('[data-testid="action-items-filter-mine"]')?.textContent).toBe('Của tôi (2)');
    expect(container.querySelector('[data-testid="action-items-filter-overdue"]')?.textContent).toBe('Quá hạn (1)');
    expect(container.querySelector('[data-testid="action-items-filter-assigned"]')?.textContent).toBe('Đã giao việc (1)');
    expect(container.querySelectorAll('[data-testid="action-item"]')).toHaveLength(3);

    // Reader 1-click Copy minutes works with member names resolved.
    const copyMinutesBtn = container.querySelector('[data-testid="results-copy-minutes"]');
    expect(copyMinutesBtn?.textContent).toBe(viMessages.meetings.results.triage.copyMinutes);
    expect(copyMinutesBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyMinutesBtn);
      await flushMicrotasks();
    });
    expect(written[0]).toContain('Họp triển khai khách A');
    expect(written[0]).toContain('Chốt kế hoạch triển khai Q1.');
    expect(written[0]).toContain('1. Gửi báo giá gấp (Chị Lan · Hạn: 15/01/2020)');
    expect(container.querySelector('[data-testid="results-copy-minutes-status"]')?.getAttribute('aria-live')).toBe('polite');
    expect(container.querySelector('[data-testid="results-copy-minutes-status"]')?.textContent).toBe(
      viMessages.meetings.results.triage.copiedMinutesStatus,
    );

    // Click Overdue pill -> narrows to 1 item and Copy checklist copies only that 1 item.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="action-items-filter-overdue"]'));
    });
    expect(container.querySelector('[data-testid="action-items-filter-overdue"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="action-item"]')).toHaveLength(1);

    const copyChecklistBtn = container.querySelector('[data-testid="results-copy-checklist"]');
    expect(copyChecklistBtn?.textContent).toBe(viMessages.meetings.results.triage.copyChecklist);
    await act(async () => {
      clickNode(copyChecklistBtn);
      await flushMicrotasks();
    });
    expect(written[1]).toBe('- [ ] Gửi báo giá gấp (Chị Lan · Hạn 15/01/2020)');
    expect(container.querySelector('[data-testid="results-copy-checklist-status"]')?.textContent).toContain('1');

    // Switch to a user with 0 matching 'mine' items to verify empty-filter state + 1-click reset.
    state.client.setQueryData(['me', 'get'], { userId: RECORDER_ID });
    await render();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="action-items-filter-mine"]'));
    });
    expect(container.querySelectorAll('[data-testid="action-item"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="action-items-filter-empty"]')?.textContent).toContain(
      viMessages.meetings.results.triage.emptyFiltered,
    );
    expect(container.querySelector('[data-testid="results-copy-checklist"]')?.hasAttribute('disabled')).toBe(true);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="action-items-filter-reset"]'));
    });
    expect(container.querySelector('[data-testid="action-items-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="action-item"]')).toHaveLength(3);

    // Zero extra RPC calls from triage & copy workbench.
    expect(state.rpcCalls).toEqual([]);
  });

  it('keeps an action item open in ActionItemEditForm visible across filter changes until cancelled', async () => {
    const draftPending = makeItem('draft-1', {
      stage: 'draft',
      status: 'suggested',
      title: 'Cập nhật bảng giá',
      who: 'Lan',
      whoUserId: READER_LAN,
      whenDate: '2099-12-20',
    });

    seedMeetingResults({
      meetingId: MEETING_ID_1,
      viewerUserId: RECORDER_ID,
      isRecorder: true,
      published: null,
      draft: makeResultView('draft', 'Bản nháp giao ban'),
      items: [draftPending],
      role: 'member',
    });

    const { container, render } = mount(
      <MeetingResults
        meetingId={MEETING_ID_1}
        slug="acme"
        readers={[READER_LAN]}
        title="Họp giao ban"
        language="vi"
      />,
      'vi',
    );
    await render();

    // Open inline ActionItemEditForm.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="action-item-edit-button"]'));
    });
    expect(container.querySelector('[data-testid="action-item-edit-form"]')).not.toBeNull();

    // Switch filter to 'assigned' (which has 0 matching items): item stays visible due to retention guard!
    await act(async () => {
      clickNode(container.querySelector('[data-testid="action-items-filter-assigned"]'));
    });
    expect(container.querySelector('[data-testid="action-items-filter-assigned"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="action-item-edit-form"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="action-items-filter-empty"]')).toBeNull();

    // Cancel edit -> retention guard releases -> empty-filter state cleanly renders.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="action-item-edit-cancel"]'));
    });
    expect(container.querySelector('[data-testid="action-item-edit-form"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="action-item"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="action-items-filter-empty"]')).not.toBeNull();
  });

  it('offers 1-click Copy minutes for non-recorder readers even with 0 action items, and hides it for unreviewed Vy drafts', async () => {
    const written = mockClipboard();
    seedMeetingResults({
      meetingId: MEETING_ID_1,
      viewerUserId: READER_LAN,
      isRecorder: false,
      published: makeResultView('published', 'Chỉ có tóm tắt chung, chưa có đầu việc.'),
      items: [],
    });

    const { container, render } = mount(
      <MeetingResults
        meetingId={MEETING_ID_1}
        slug="acme"
        readers={[READER_LAN]}
        title="Họp cập nhật"
        language="vi"
      />,
      'vi',
    );
    await render();

    expect(container.querySelector('[data-testid="action-items-triage-bar"]')).toBeNull();
    const copyBtn = container.querySelector('[data-testid="results-copy-minutes"]');
    expect(copyBtn).not.toBeNull();

    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(written[0]).toContain('Chỉ có tóm tắt chung, chưa có đầu việc.');

    // Unreviewed AI draft for recorder hides Copy minutes and disables Copy checklist until reviewed.
    seedMeetingResults({
      meetingId: MEETING_ID_2,
      viewerUserId: RECORDER_ID,
      isRecorder: true,
      published: null,
      draft: makeResultView('draft', 'Vy tóm tắt chưa duyệt', [], true),
      items: [makeItem('vy-item-1', { stage: 'draft', tainted: true, title: 'Việc Vy đề xuất' })],
    });
    await render(
      <MeetingResults
        meetingId={MEETING_ID_2}
        slug="acme"
        readers={[READER_LAN]}
        title="Họp chờ duyệt"
        language="vi"
      />,
    );
    expect(container.querySelector('[data-testid="results-copy-minutes"]')).toBeNull();
    expect(container.querySelector('[data-testid="results-copy-checklist"]')?.hasAttribute('disabled')).toBe(true);
  });

  it('resets active triage filter and copy feedback when meetingId changes', async () => {
    mockClipboard();
    seedMeetingResults({
      meetingId: MEETING_ID_1,
      viewerUserId: READER_LAN,
      isRecorder: false,
      published: makeResultView('published', 'Biên bản 1'),
      items: [makeItem('m1-i1', { status: 'suggested', title: 'Việc họp 1' })],
    });
    seedMeetingResults({
      meetingId: MEETING_ID_2,
      viewerUserId: READER_LAN,
      isRecorder: false,
      published: makeResultView('published', 'Biên bản 2'),
      items: [makeItem('m2-i1', { status: 'suggested', title: 'Việc họp 2' })],
    });

    const { container, render } = mount(
      <MeetingResults meetingId={MEETING_ID_1} slug="acme" readers={[READER_LAN]} title="Họp 1" language="vi" />,
      'vi',
    );
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="action-items-filter-assigned"]'));
      clickNode(container.querySelector('[data-testid="results-copy-minutes"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="action-items-filter-assigned"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="results-copy-minutes"]')?.textContent).toBe(
      viMessages.meetings.results.triage.copiedMinutes,
    );

    // Switch meetingId -> active filter resets to All and copy button resets to idle.
    await render(
      <MeetingResults meetingId={MEETING_ID_2} slug="acme" readers={[READER_LAN]} title="Họp 2" language="vi" />,
    );
    expect(container.querySelector('[data-testid="action-items-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="results-copy-minutes"]')?.textContent).toBe(
      viMessages.meetings.results.triage.copyMinutes,
    );
    expect(container.querySelector('[data-testid="results-copy-minutes-status"]')?.textContent).toBe('');
  });

  it('announces clipboard success/failure via aria-live="polite" and cleans up reset timer on unmount', async () => {
    let shouldFail = false;
    mockClipboard(async () => {
      if (shouldFail) throw new Error('clipboard denied');
    });

    const { container, root, render } = mount(
      <ResultsCopyButton
        text="- [ ] Send quote (Ms Lan · Due 2026-12-20)"
        label={en.meetings.results.triage.copyChecklist}
        copiedLabel={en.meetings.results.triage.copiedChecklist}
        copiedAnnouncement="Copied 1 action item to clipboard."
        failedAnnouncement={en.meetings.results.triage.copyFailed}
        testId="unit-results-copy"
      />,
      'en',
    );

    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      await render();
      const btn = container.querySelector('[data-testid="unit-results-copy"]');
      const status = container.querySelector('[data-testid="unit-results-copy-status"]');
      expect(status?.getAttribute('role')).toBe('status');
      expect(status?.getAttribute('aria-live')).toBe('polite');
      expect(status?.textContent).toBe('');

      // Clipboard denial announces error without throwing.
      shouldFail = true;
      await act(async () => {
        clickNode(btn);
        await flushMicrotasks();
      });
      expect(status?.textContent).toBe(en.meetings.results.triage.copyFailed);
      expect(status?.className).toContain('text-destructive');

      // Clipboard success announces copied and schedules a reset timer.
      shouldFail = false;
      await act(async () => {
        clickNode(btn);
        await flushMicrotasks();
      });
      expect(btn?.textContent).toBe(en.meetings.results.triage.copiedChecklist);
      expect(status?.textContent).toBe('Copied 1 action item to clipboard.');

      const clearCountBeforeUnmount = clearSpy.mock.calls.length;
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
      expect(clearSpy.mock.calls.length).toBeGreaterThan(clearCountBeforeUnmount);

      // Advancing timers after unmount must not throw.
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
    } finally {
      clearSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('maintains bilingual vi/en key parity with zero em dashes', () => {
    const viTriage = viMessages.meetings.results.triage;
    const enTriage = en.meetings.results.triage;
    expect(Object.keys(viTriage).sort()).toEqual(Object.keys(enTriage).sort());
    for (const value of [...Object.values(viTriage), ...Object.values(enTriage)]) {
      expect(value.trim().length).toBeGreaterThan(0);
      expect(value).not.toContain('\u2014');
    }
  });
});
