// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Granola-calm MeetingDetail & MeetingResults 3-zone reflow with Post-Meeting Command Hub (#11995, Slice 4):
// 3-zone DOM order (Summary + Action Items above Command Hub above Grouped Handoffs), default 'all' visibility of
// handoff anchors, group filter pills with auto-reset on anchor jump, Tier 1 batch execution with overlap exclusion,
// header PostMeetingHubTrigger cross-tab jump to summary, followup 2-group filter default 'all', reduced-motion CSS
// safety, zero em dashes, and Vy single Q&A compliance.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createContext, useContext, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionItemView, MeetingDetail, MeetingResults as MeetingResultsData } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000011995';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const CLEAN_ITEM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const MANUAL_ITEM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const DEAL_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PROJECT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PORTAL_LINK_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PARTY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  modules: ['kernel', 'meetings', 'notes', 'crm', 'projects', 'finance', 'social', 'sign', 'hr'] as string[],
  aiEnabled: true,
  acceptCleanCalls: [] as Array<Record<string, unknown>>,
  fromMeetingSummaryCalls: [] as Array<Record<string, unknown>>,
  fromMeetingActionItemCalls: [] as Array<Record<string, unknown>>,
  invalidatedKeys: [] as unknown[],
  sheetOnOpenChange: null as ((open: boolean) => void) | null,
  dealConfirmCalls: [] as Array<Record<string, unknown>>,
  portalSaveCalls: [] as Array<Record<string, unknown>>,
  followupSendCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
  apiUrl: (path: string, origin = '') => `${origin}${path}`,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, aiEnabled: state.aiEnabled }),
}));

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/org-modules.ts')>()),
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });
  const origInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    if (filters?.queryKey !== undefined) state.invalidatedKeys.push(filters.queryKey);
    return origInvalidate({
      ...filters,
      refetchType: 'none',
    } as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;

  const buildOpKey = (
    path: string[],
    opts?: { input?: unknown; type?: string },
    defaultType?: string,
  ): readonly unknown[] => {
    const meta: Record<string, unknown> = {};
    if (opts && 'input' in opts && opts.input !== undefined) meta.input = opts.input;
    const effectiveType = opts?.type ?? defaultType;
    if (effectiveType !== undefined) meta.type = effectiveType;
    return [path, meta];
  };

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown>; type?: string }) => ({
            queryKey: buildOpKey(path, opts, 'query'),
            queryFn: async () => new Promise(() => undefined),
          });
        }
        if (prop === 'queryKey') {
          return (opts?: { input?: unknown; type?: string }) => buildOpKey(path, opts, 'query');
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown; type?: string }) => buildOpKey(path, opts);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            const payload = input ?? {};
            if (route === 'meetings.actionItems.acceptClean') {
              state.acceptCleanCalls.push(payload);
              return { accepted: 1 };
            }
            if (route === 'notes.fromMeetingSummary') {
              state.fromMeetingSummaryCalls.push(payload);
              return { noteId: 'note-11995', revision: 1 };
            }
            if (route === 'notes.todos.fromMeetingActionItem') {
              state.fromMeetingActionItemCalls.push(payload);
              const ids = Array.isArray(payload.itemIds) ? payload.itemIds : [];
              return {
                todos: ids.map((actionItemId, i) => ({
                  actionItemId,
                  todoId: `todo-${i + 1}`,
                  revision: 1,
                })),
              };
            }
            if (route === 'meetings.dealUpdate.confirm') {
              state.dealConfirmCalls.push(payload);
              return {
                dealId: payload.dealId ?? DEAL_ID,
                taskId: 'task-deal-1',
                noteSaved: true,
                remindersClosed: 0,
              };
            }
            if (route === 'projects.portal.updateSaveDraft') {
              state.portalSaveCalls.push(payload);
              return { updateId: 'portal-upd-1', status: 'draft' };
            }
            if (route === 'meetings.followup.send') {
              state.followupSendCalls.push(payload);
              return { queued: 2 };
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
    fetchVideoTicket: vi.fn(async () => 'ticket-1'),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
    setCurrentOrg: vi.fn(),
    assembleLivePieces: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

vi.mock('../src/i18n/provider.tsx', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLocaleSetting: () => ({ locale: 'vi' as const, setLocale: () => undefined }),
  useFormat: () => ({
    date: (v: string | null | undefined) => (v ? `d:${v.slice(0, 10)}` : ''),
    dateTime: (v: string | null | undefined) => (v ? `dt:${v.slice(0, 16)}` : ''),
    time: (v: string | null | undefined) => (v ? `t:${v.slice(11, 16)}` : ''),
    weekdayShort: () => 'T2',
    number: (v: number | bigint | string) => String(v),
    decimal: (v: string) => v,
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string | null | undefined, currency = 'VND') => `${amount ?? ''} ${currency}`,
    fileSize: (bytes: number) => `${bytes} B`,
    monthYear: (v: string) => v.slice(0, 7),
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme', id: MEETING_ID }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest },
        children,
      ),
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

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      if (open) state.sheetOnOpenChange = onOpenChange ?? null;
      return open ? h('div', { 'data-slot': 'sheet' }, children) : null;
    },
    SheetContent: ({
      children,
      closeLabel,
      side = 'right',
      finalFocus: _finalFocus,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      side?: string;
      finalFocus?: unknown;
      [k: string]: unknown;
    }) =>
      h(
        'section',
        { role: 'dialog', 'data-slot': 'sheet-content', 'data-side': side, 'data-close-label': closeLabel, ...rest },
        children,
      ),
    SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('header', { 'data-slot': 'sheet-header', className }, children),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('h2', { 'data-slot': 'sheet-title', className }, children),
    SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('p', { 'data-slot': 'sheet-description', className }, children),
    SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('div', { 'data-slot': 'sheet-body', className }, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createElement: h } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((v: string) => void) | undefined }>({
    value: 'summary',
  });
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
      ...rest
    }: {
      value: string;
      onValueChange?: (v: string) => void;
      children?: ReactNode;
      [k: string]: unknown;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value, onValueChange } },
        h('div', { 'data-slot': 'tabs', ...rest }, children),
      ),
    TabsList: ({ children, variant: _variant, ...rest }: { children?: ReactNode; variant?: string; [k: string]: unknown }) =>
      h('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({
      value,
      keepMounted,
      children,
      ...rest
    }: {
      value: string;
      keepMounted?: boolean;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      const isSelected = ctx.value === value;
      if (!isSelected && !keepMounted) return null;
      return h('div', { role: 'tabpanel', hidden: !isSelected, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingResults } = await import('../src/components/meeting-results.tsx');
const { MeetingDetailPage } = await import('../src/routes/meeting-detail.tsx');

function makeActionItem(id: string, over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi báo giá cập nhật cho khách hàng',
    who: 'Lan',
    whoUserId: RECORDER_ID,
    when: 'Thứ Sáu',
    whenDate: '2026-12-25',
    transcriptSeconds: 45,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [{ id: 'pos-1', title: 'Kinh doanh' }],
    clean: false,
    suggestion: null,
    ...over,
  };
}

function makePublishedResults(over: Partial<MeetingResultsData> = {}): MeetingResultsData {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    draft: null,
    published: {
      id: 'res-pub-1',
      feature: 'manual',
      stage: 'published',
      summary: 'Thống nhất lộ trình triển khai giai đoạn 1 và mốc bàn giao.',
      decisions: ['Giữ nguyên đơn giá gói SME'],
      tainted: false,
    },
    items: [
      makeActionItem(CLEAN_ITEM_ID, {
        title: 'Gửi hợp đồng bản mềm',
        clean: true,
      }),
      makeActionItem(MANUAL_ITEM_ID, {
        title: 'Xác nhận lịch đào tạo với khách',
        whoUserId: null,
        whenDate: null,
        clean: false,
      }),
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

function makeMeetingDetail(over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: MEETING_ID,
    title: 'Họp chốt kế hoạch quý 1',
    language: 'vi',
    visibility: 'attendees',
    status: 'ready',
    recorderUserId: RECORDER_ID,
    startedAt: '2026-12-20T02:00:00.000Z',
    endedAt: '2026-12-20T02:45:00.000Z',
    lengthSeconds: 2700,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-20',
    textRetentionDate: null,
    hasAudio: false,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 2,
    createdAt: '2026-12-20T02:00:00.000Z',
    updatedAt: '2026-12-20T02:45:00.000Z',
    consentMethod: 'told_at_start',
    consentConfirmedBy: RECORDER_ID,
    consentConfirmedAt: '2026-12-20T01:59:00.000Z',
    consentNoticeVersion: 'v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [RECORDER_ID],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
    ...over,
  };
}

function qk(path: readonly string[], input?: Record<string, unknown>): readonly unknown[] {
  return input !== undefined ? [path, { input, type: 'query' }] : [path, { type: 'query' }];
}

function seedRichPublishedCache(options: { includeSecondaryHandoffs?: boolean } = {}): void {
  const includeSecondary = options.includeSecondaryHandoffs ?? true;
  state.client.setQueryData(qk(['me', 'get']), {
    userId: RECORDER_ID,
    email: 'lan@example.com',
    orgs: [{ slug: 'acme', role: 'owner' }],
  });
  state.client.setQueryData(qk(['org', 'get']), {
    orgId: 'org-1',
    slug: 'acme',
    name: 'Acme VN',
    role: 'owner',
    members: [{ userId: RECORDER_ID, displayName: 'Chị Lan', email: 'lan@example.com', role: 'owner' }],
  });
  state.client.setQueryData(qk(['meetings', 'get'], { meetingId: MEETING_ID }), makeMeetingDetail());
  state.client.setQueryData(qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }), makePublishedResults());
  state.client.setQueryData(qk(['meetings', 'results', 'summaryStatus'], { meetingId: MEETING_ID }), {
    meetingId: MEETING_ID,
    enabled: state.aiEnabled,
  });
  state.client.setQueryData(qk(['meetings', 'transcript', 'get'], { meetingId: MEETING_ID }), {
    meetingId: MEETING_ID,
    isRecorder: true,
    stage: 'published',
    segments: [
      {
        id: 'seg-1',
        startSeconds: 10,
        endSeconds: 20,
        speakerLabel: 'Chị Lan',
        text: 'Chúng ta chốt lịch bàn giao tuần sau.',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
    ],
  });
  state.client.setQueryData(qk(['notes', 'meetingHandoffState'], { meetingId: MEETING_ID }), {
    summaryNoteId: null,
    summaryNoteRevision: null,
    summaryNoteDocKind: null,
    summaryNoteSopStatus: null,
    summaryNoteReviewDueOn: null,
    actionItemTodos: [],
  });
  state.client.setQueryData(qk(['notes', 'notebooks', 'list'], {}), {
    notebooks: [],
    allCount: 0,
    unfiledCount: 0,
  });
  state.client.setQueryData(qk(['meetings', 'minutesLink', 'list'], { meetingId: MEETING_ID }), {
    enabled: true,
    items: [],
  });

  if (includeSecondary) {
    state.client.setQueryData(qk(['meetings', 'minutesEsign', 'get'], {}), { enabled: true });
    state.client.setQueryData(qk(['meetings', 'dealUpdate', 'status'], { meetingId: MEETING_ID }), {
      meetingId: MEETING_ID,
      available: true,
      enabled: false,
      reason: 'off',
      deal: { id: DEAL_ID, title: 'Gói SME Q1', stage: 'proposal' },
      minutesKey: 'mk-1',
      orgVisible: false,
    });
    state.client.setQueryData(qk(['meetings', 'portalUpdate', 'source'], { meetingId: MEETING_ID }), {
      meetingId: MEETING_ID,
      hasPublishedMinutes: true,
      defaultDraft: { title: 'Cập nhật tiến độ tuần 1', bodyMd: 'Đã hoàn thành khảo sát.' },
      projects: [
        {
          projectId: PROJECT_ID,
          projectName: 'Triển khai ERP',
          links: [{ portalLinkId: PORTAL_LINK_ID, label: 'Portal khách hàng' }],
        },
      ],
      ai: { enabled: false, reason: 'off', estimate: null },
      minutes: null,
    });
    state.client.setQueryData(qk(['meetings', 'next', 'status'], { meetingId: MEETING_ID }), {
      meetingId: MEETING_ID,
      title: 'Họp rà soát tiếp theo',
      startMinute: 540,
      lengthMinutes: 45,
      agenda: ['Xác nhận lịch đào tạo với khách'],
      candidates: [{ day: '2026-12-28', added: false, itemTitle: 'Xác nhận lịch đào tạo' }],
      suggestions: [],
    });
    state.client.setQueryData(qk(['meetings', 'payPromise', 'check'], { meetingId: MEETING_ID }), {
      meetingId: MEETING_ID,
      parties: [{ partyId: PARTY_ID, name: 'Công ty Minh Anh', pausedUntil: null }],
      proposal: {
        promisedOn: '2026-12-30',
        citedLine: 'Khách hẹn thanh toán trước 30/12',
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
      },
    });
    state.client.setQueryData(qk(['meetings', 'links', 'list'], { meetingId: MEETING_ID }), [
      { id: 'lnk-1', kind: 'party', targetId: PARTY_ID, label: 'Công ty Minh Anh' },
    ]);
    state.client.setQueryData(qk(['crm', 'contacts', 'conversations'], { partyId: PARTY_ID }), [
      {
        id: 'conv-zalo-1',
        kind: 'direct',
        channel: { provider: 'zalo_oa' },
        lastMessageAt: '2026-12-20T03:00:00.000Z',
      },
    ]);
    state.client.setQueryData(qk(['meetings', 'minutesHr', 'list'], { meetingId: MEETING_ID }), {
      enabled: true,
      legalSignOffReady: true,
      items: [],
    });
    state.client.setQueryData(
      qk(['sign', 'envelope', 'by_source'], { sourceKind: 'meeting_minutes', sourceIds: [MEETING_ID] }),
      { items: [] },
    );
  }
}

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('Expected node to exist before click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

function isHiddenNode(node: FakeDomNode | null): boolean {
  if (!node) return true;
  return node.hasAttribute('hidden') || (node as unknown as { hidden?: boolean }).hidden === true;
}

describe('MeetingResults 3-zone reflow and Post-Meeting Command Hub (#11995)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.modules = ['kernel', 'meetings', 'notes', 'crm', 'projects', 'finance', 'social', 'sign', 'hr'];
    state.aiEnabled = true;
    state.acceptCleanCalls = [];
    state.fromMeetingSummaryCalls = [];
    state.fromMeetingActionItemCalls = [];
    state.invalidatedKeys = [];
    state.sheetOnOpenChange = null;
    state.dealConfirmCalls = [];
    state.portalSaveCalls = [];
    state.followupSendCalls = [];
    state.client.getMutationCache().clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
  });

  it('orders Zone 1 (Published Summary + Action Items) before Zone 2 (Command Hub) and Zone 3 (Grouped Handoffs), with all anchors visible by default', () => {
    seedRichPublishedCache({ includeSecondaryHandoffs: true });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <MeetingResults
            meetingId={MEETING_ID}
            slug="acme"
            visibility="attendees"
            title="Họp chốt kế hoạch quý 1"
            readers={[RECORDER_ID]}
            signInfo={{
              startedAt: '2026-12-20T02:00:00.000Z',
              createdAt: '2026-12-20T02:00:00.000Z',
              endedAt: '2026-12-20T02:45:00.000Z',
              recorderUserId: RECORDER_ID,
              companyName: 'Acme VN',
              orgMembers: [{ userId: RECORDER_ID, displayName: 'Chị Lan', email: 'lan@example.com' }],
              canEdit: true,
            }}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    const summaryIdx = html.indexOf('Đã chia sẻ cho người dự họp');
    const actionsIdx = html.indexOf('data-testid="meeting-results-action-items"');
    const acceptCleanIdx = html.indexOf('data-testid="accept-clean-button"');
    const hubIdx = html.indexOf('data-testid="post-meeting-command-hub"');
    const handoffsIdx = html.indexOf('data-testid="meeting-results-zone-handoffs"');
    const authoringIdx = html.indexOf('data-testid="meeting-results-authoring-tools"');

    expect(summaryIdx).toBeGreaterThan(-1);
    expect(actionsIdx).toBeGreaterThan(summaryIdx);
    expect(acceptCleanIdx).toBeGreaterThan(actionsIdx);
    expect(hubIdx).toBeGreaterThan(acceptCleanIdx);
    expect(handoffsIdx).toBeGreaterThan(hubIdx);
    expect(authoringIdx).toBeGreaterThan(handoffsIdx);

    // Every handoff anchor is mounted under default 'all' filter without hidden attribute.
    for (const anchorId of [
      'handoff-actions',
      'handoff-note',
      'handoff-deal',
      'handoff-portal',
      'handoff-next',
      'handoff-pay-promise',
      'handoff-followup',
      'handoff-zalo',
      'handoff-chat',
      'handoff-link',
      'handoff-esign',
      'handoff-hr',
    ]) {
      expect(html).toContain(`id="${anchorId}"`);
    }
    expect(html).toContain('data-testid="meeting-handoff-filter-all"');
    expect(html).not.toMatch(/data-testid="meeting-handoff-group-[^"]+"[^>]*hidden/);
    // Payment promise anchor lives in the governance group matching PostMeetingCommandHub taxonomy.
    const govGroupIdx = html.indexOf('data-testid="meeting-handoff-group-governance"');
    const payPromiseIdx = html.indexOf('id="handoff-pay-promise"');
    expect(govGroupIdx).toBeGreaterThan(-1);
    expect(payPromiseIdx).toBeGreaterThan(govGroupIdx);
  });

  it('hides actionable eSign hub item and orphan Governance heading for a viewer reader without existing envelopes', () => {
    state.modules = ['kernel', 'meetings', 'notes', 'sign'];
    seedRichPublishedCache({ includeSecondaryHandoffs: false });
    state.client.setQueryData(qk(['org', 'get']), {
      orgId: 'org-1',
      slug: 'acme',
      name: 'Acme VN',
      role: 'viewer',
      members: [{ userId: RECORDER_ID, displayName: 'Chị Lan', email: 'lan@example.com', role: 'viewer' }],
    });
    state.client.setQueryData(
      qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }),
      makePublishedResults({ isRecorder: false }),
    );
    state.client.setQueryData(qk(['meetings', 'minutesEsign', 'get'], {}), { enabled: true });
    state.client.setQueryData(
      qk(['sign', 'envelope', 'by_source'], { sourceKind: 'meeting_minutes', sourceIds: [MEETING_ID] }),
      { items: [] },
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
          <MeetingResults
            meetingId={MEETING_ID}
            slug="acme"
            visibility="org"
            title="Weekly Sync"
            readers={[RECORDER_ID]}
            signInfo={{
              startedAt: '2026-12-20T02:00:00.000Z',
              createdAt: '2026-12-20T02:00:00.000Z',
              endedAt: '2026-12-20T02:45:00.000Z',
              recorderUserId: RECORDER_ID,
              companyName: 'Acme VN',
              orgMembers: [{ userId: RECORDER_ID, displayName: 'Chị Lan', email: 'lan@example.com' }],
              canEdit: false,
            }}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).not.toContain('data-testid="post-hub-action-minutes_esign"');
    expect(html).not.toContain('Finance, eSign &amp; HR');
  });

  it('omits orphan group headings when no CRM/Projects or Governance handoffs apply', () => {
    state.modules = ['kernel', 'meetings', 'notes'];
    seedRichPublishedCache({ includeSecondaryHandoffs: false });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
          <MeetingResults
            meetingId={MEETING_ID}
            slug="acme"
            visibility="org"
            title="Weekly Sync"
            readers={[RECORDER_ID]}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('Notes &amp; Tasks');
    expect(html).toContain('Send &amp; Share');
    expect(html).not.toContain('CRM, Projects &amp; Calendar');
    expect(html).not.toContain('Finance, eSign &amp; HR');
  });

  it('filters handoff groups and auto-resets filter to all when jumping to an anchor from PostMeetingCommandHub', async () => {
    seedRichPublishedCache({ includeSecondaryHandoffs: true });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingResults
              meetingId={MEETING_ID}
              slug="acme"
              visibility="attendees"
              title="Họp chốt kế hoạch quý 1"
              readers={[RECORDER_ID]}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const deliveryFilter = container.querySelector('[data-testid="meeting-handoff-filter-delivery"]');
    const allFilter = container.querySelector('[data-testid="meeting-handoff-filter-all"]');
    const notesGroup = container.querySelector('[data-testid="meeting-handoff-group-notes_tasks"]');
    const crmGroup = container.querySelector('[data-testid="meeting-handoff-group-crm_projects"]');
    const deliveryGroup = container.querySelector('[data-testid="meeting-handoff-group-delivery"]');

    expect(allFilter?.getAttribute('aria-pressed')).toBe('true');
    expect(isHiddenNode(notesGroup)).toBe(false);
    expect(isHiddenNode(crmGroup)).toBe(false);
    expect(isHiddenNode(deliveryGroup)).toBe(false);

    // Filter down to delivery only.
    await act(async () => {
      clickNode(deliveryFilter);
    });
    expect(deliveryFilter?.getAttribute('aria-pressed')).toBe('true');
    expect(isHiddenNode(deliveryGroup)).toBe(false);
    expect(isHiddenNode(notesGroup)).toBe(true);
    expect(isHiddenNode(crmGroup)).toBe(true);

    // Attach scroll spy to #handoff-deal and jump from Command Hub Tier 2 deal_update button.
    const dealAnchor = container.querySelector('[id="handoff-deal"]');
    expect(dealAnchor).not.toBeNull();
    const scrollSpy = vi.fn();
    (dealAnchor as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    const dealReviewBtn = container.querySelector('[data-testid="post-hub-action-deal_update"]');
    expect(dealReviewBtn).not.toBeNull();
    await act(async () => {
      clickNode(dealReviewBtn);
    });

    // Filter must auto-reset back to 'all', unhiding CRM group and highlighting #handoff-deal.
    expect(container.querySelector('[data-testid="meeting-handoff-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(isHiddenNode(crmGroup)).toBe(false);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(dealAnchor?.getAttribute('data-hub-highlight')).toBe('true');

    // Clicking open_actions review button with Notes enabled must jump to Zone 1 #handoff-actions, NOT Zone 3 #handoff-note.
    const actionsAnchor = container.querySelector('[id="handoff-actions"]');
    const noteAnchor = container.querySelector('[id="handoff-note"]');
    expect(actionsAnchor).not.toBeNull();
    expect(noteAnchor).not.toBeNull();
    const actionsScrollSpy = vi.fn();
    const noteScrollSpy = vi.fn();
    (actionsAnchor as unknown as { scrollIntoView: typeof actionsScrollSpy }).scrollIntoView = actionsScrollSpy;
    (noteAnchor as unknown as { scrollIntoView: typeof noteScrollSpy }).scrollIntoView = noteScrollSpy;

    const openActionsBtn = container.querySelector('[data-testid="post-hub-action-open_actions"]');
    expect(openActionsBtn).not.toBeNull();
    await act(async () => {
      clickNode(openActionsBtn);
    });
    expect(actionsScrollSpy).toHaveBeenCalledTimes(1);
    expect(actionsAnchor?.getAttribute('data-hub-highlight')).toBe('true');
    expect(noteScrollSpy).not.toHaveBeenCalled();
    expect(noteAnchor?.getAttribute('data-hub-highlight')).toBeNull();
  });

  it('blocks header hub acceptClean when an action item is being edited and forwards selected notebook to header save_minutes_note', async () => {
    seedRichPublishedCache({ includeSecondaryHandoffs: false });
    state.client.setQueryData(
      qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }),
      makePublishedResults({
        items: [
          makeActionItem(CLEAN_ITEM_ID, { stage: 'draft', title: 'Gửi hợp đồng bản mềm', clean: true }),
          makeActionItem(MANUAL_ITEM_ID, { stage: 'draft', title: 'Chốt lịch đào tạo', clean: false }),
        ],
      }),
    );
    state.client.setQueryData(qk(['notes', 'notebooks', 'list'], {}), {
      notebooks: [{ id: 'nb-sales', name: 'Kinh doanh', visibility: 'private', mine: true, stackName: null }],
      allCount: 1,
      unfiledCount: 0,
    });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingDetailPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Pick a notebook in SaveSummaryAsNote so header hub inherits it.
    const notebookSelect = container.querySelector('[data-testid="save-summary-notebook-select"]');
    expect(notebookSelect).not.toBeNull();
    await act(async () => {
      (notebookSelect as unknown as { value: string }).value = 'nb-sales';
      notebookSelect!.dispatchEvent({ type: 'change', bubbles: true });
    });

    // Start editing the first draft action item.
    const editBtn = container.querySelector('[data-testid="action-item-edit-button"]');
    expect(editBtn).not.toBeNull();
    await act(async () => {
      clickNode(editBtn);
    });
    expect(container.querySelector('[data-testid="action-item-edit-form"]')).not.toBeNull();

    // Open header PostMeetingHubTrigger and run batch: accept_clean_tasks must be blocked while edit is open.
    const hubTrigger = container.querySelector('[data-testid="post-meeting-hub-trigger"]');
    await act(async () => {
      clickNode(hubTrigger);
    });
    const hubSheet = container.querySelector('[data-testid="post-meeting-hub-sheet"]');
    const sheetRunBtn = hubSheet?.querySelector('[data-testid="post-hub-batch-run"]') ?? null;
    expect(sheetRunBtn).not.toBeNull();

    await act(async () => {
      clickNode(sheetRunBtn);
      await flushMicrotasks();
    });

    expect(state.acceptCleanCalls).toHaveLength(0);
    const acceptOutcome = hubSheet?.querySelector('[data-testid="post-hub-outcome-accept_clean_tasks"]');
    expect(acceptOutcome?.getAttribute('data-status')).toBe('error');
    expect(state.fromMeetingSummaryCalls).toHaveLength(1);
    expect(state.fromMeetingSummaryCalls[0]?.notebookId).toBe('nb-sales');
  });

  it('allows PostMeetingCommandHub to reach allDone when note is saved, actions are done, and no chat webhook is configured', () => {
    state.modules = ['kernel', 'meetings', 'notes', 'finance'];
    seedRichPublishedCache({ includeSecondaryHandoffs: false });
    state.client.setQueryData(
      qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }),
      makePublishedResults({
        items: [makeActionItem(CLEAN_ITEM_ID, { status: 'accepted', clean: false })],
      }),
    );
    state.client.setQueryData(qk(['notes', 'meetingHandoffState'], { meetingId: MEETING_ID }), {
      summaryNoteId: 'note-saved-1',
      summaryNoteRevision: 1,
      summaryNoteDocKind: 'note',
      summaryNoteSopStatus: null,
      summaryNoteReviewDueOn: null,
      actionItemTodos: [],
    });
    state.client.setQueryData(qk(['meetings', 'followup', 'replies'], { meetingId: MEETING_ID }), {
      recipients: [{ email: 'client@example.com', repliedAt: '2026-12-21T02:00:00.000Z' }],
    });
    state.client.setQueryData(qk(['meetings', 'minutesLink', 'list'], { meetingId: MEETING_ID }), {
      enabled: true,
      items: [{ id: 'ml-1', state: 'live' }],
    });
    state.client.setQueryData(qk(['meetings', 'payPromise', 'check'], { meetingId: MEETING_ID }), {
      meetingId: MEETING_ID,
      parties: [{ partyId: PARTY_ID, name: 'Công ty Minh Anh', pausedUntil: '2026-12-30' }],
      proposal: {
        promisedOn: '2026-12-30',
        citedLine: 'Khách hẹn thanh toán trước 30/12',
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
      },
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <MeetingResults
            meetingId={MEETING_ID}
            slug="acme"
            visibility="attendees"
            title="Họp chốt kế hoạch quý 1"
            readers={[RECORDER_ID]}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="post-hub-all-done"');
    expect(html).not.toContain('data-testid="post-hub-review-chat_post"');
  });

  it('tracks chat_post via QueryCache without fetching sensitive chat.preview and keeps queued->failed pending until sent', async () => {
    state.modules = ['kernel', 'meetings', 'notes'];
    seedRichPublishedCache({ includeSecondaryHandoffs: false });
    state.client.setQueryData(qk(['org', 'get']), {
      orgId: 'org-1',
      slug: 'acme',
      name: 'Acme VN',
      role: 'member',
      members: [{ userId: RECORDER_ID, displayName: 'Chị Lan', email: 'lan@example.com', role: 'member' }],
    });
    state.client.setQueryData(
      qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }),
      makePublishedResults({
        items: [makeActionItem(CLEAN_ITEM_ID, { status: 'accepted', clean: false })],
      }),
    );
    state.client.setQueryData(qk(['notes', 'meetingHandoffState'], { meetingId: MEETING_ID }), {
      summaryNoteId: 'note-saved-1',
      summaryNoteRevision: 1,
      summaryNoteDocKind: 'note',
      summaryNoteSopStatus: null,
      summaryNoteReviewDueOn: null,
      actionItemTodos: [],
    });
    state.client.setQueryData(qk(['meetings', 'followup', 'replies'], { meetingId: MEETING_ID }), {
      recipients: [{ email: 'client@example.com', repliedAt: '2026-12-21T02:00:00.000Z' }],
    });
    state.client.setQueryData(qk(['meetings', 'minutesLink', 'list'], { meetingId: MEETING_ID }), {
      enabled: true,
      items: [{ id: 'ml-1', state: 'live' }],
    });
    const channelId = '11111111-1111-4111-8111-111111111119';

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingResults
              meetingId={MEETING_ID}
              slug="acme"
              visibility="attendees"
              title="Họp chốt kế hoạch quý 1"
              readers={[RECORDER_ID]}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    // No QueryObserver is mounted on sensitive meetings.chat.preview (preserves ChatBody gcTime: 0).
    expect(
      state.client
        .getQueryCache()
        .findAll({ queryKey: [['meetings', 'chat', 'preview'], {}] })
        .every((q) => q.getObserversCount() === 0),
    ).toBe(true);

    // When a member recorder opens the chat dialog, chat.preview populates the cache with channels;
    // closing the dialog (removing chat.preview via gcTime: 0) must keep chat_post sticky in the hub.
    await act(async () => {
      state.client.setQueryData(qk(['meetings', 'chat', 'preview'], { meetingId: MEETING_ID }), {
        channels: [
          {
            id: channelId,
            kind: 'slack',
            label: '#sales',
            last: 'none',
          },
        ],
      });
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="post-hub-review-chat_post"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="post-hub-all-done"]')).toBeNull();

    await act(async () => {
      state.client.removeQueries({ queryKey: [['meetings', 'chat', 'preview'], { input: { meetingId: MEETING_ID } }] });
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="post-hub-review-chat_post"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="post-hub-all-done"]')).toBeNull();

    // A queued post that fails must stay pending (never falsely mark chat_post or allDone).
    await act(async () => {
      state.client.setQueryData(qk(['meetings', 'chat', 'status'], { meetingId: MEETING_ID, channelId }), {
        state: 'queued',
        code: null,
      });
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="post-hub-all-done"]')).toBeNull();

    await act(async () => {
      state.client.setQueryData(qk(['meetings', 'chat', 'status'], { meetingId: MEETING_ID, channelId }), {
        state: 'failed',
        code: 'CHANNEL_SERVER_ERROR',
      });
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="post-hub-all-done"]')).toBeNull();

    // Once PostOutcome polls meetings.chat.status and observes 'sent', chat_post transitions to done.
    await act(async () => {
      state.client.setQueryData(qk(['meetings', 'chat', 'status'], { meetingId: MEETING_ID, channelId }), {
        state: 'sent',
        code: null,
      });
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="post-hub-all-done"]')).not.toBeNull();
  });

  it('marks deal_update, portal_update, and email_followup done in both inline and header hubs when their mutations succeed', async () => {
    state.modules = ['kernel', 'meetings', 'notes', 'crm', 'projects'];
    seedRichPublishedCache({ includeSecondaryHandoffs: true });
    state.client.setQueryData(
      qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }),
      makePublishedResults({
        items: [makeActionItem(CLEAN_ITEM_ID, { status: 'accepted', clean: false })],
      }),
    );
    state.client.setQueryData(qk(['notes', 'meetingHandoffState'], { meetingId: MEETING_ID }), {
      summaryNoteId: 'note-saved-1',
      summaryNoteRevision: 1,
      summaryNoteDocKind: 'note',
      summaryNoteSopStatus: null,
      summaryNoteReviewDueOn: null,
      actionItemTodos: [],
    });
    state.client.setQueryData(qk(['meetings', 'next', 'status'], { meetingId: MEETING_ID }), {
      meetingId: MEETING_ID,
      title: 'Họp rà soát',
      startMinute: 540,
      lengthMinutes: 45,
      agenda: [],
      candidates: [],
      suggestions: [],
    });
    state.client.setQueryData(qk(['meetings', 'payPromise', 'check'], { meetingId: MEETING_ID }), {
      meetingId: MEETING_ID,
      parties: [],
      proposal: null,
    });
    state.client.setQueryData(qk(['meetings', 'links', 'list'], { meetingId: MEETING_ID }), []);
    state.client.setQueryData(qk(['meetings', 'minutesLink', 'list'], { meetingId: MEETING_ID }), {
      enabled: true,
      items: [{ id: 'ml-1', state: 'live' }],
    });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingDetailPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="post-hub-all-done"]')).toBeNull();

    // Simulate successful dealUpdate.confirm, portal updateSaveDraft, and followup.send mutations in the shared MutationCache.
    await act(async () => {
      const mDeal = state.client.getMutationCache().build(state.client, {
        mutationFn: async (v: Record<string, unknown>) => ({
          dealId: v.dealId,
          taskId: 'task-deal-1',
          noteSaved: true,
          remindersClosed: 0,
        }),
      });
      await mDeal.execute({ meetingId: MEETING_ID, dealId: DEAL_ID, minutesKey: 'mk-1' });

      const mPortal = state.client.getMutationCache().build(state.client, {
        mutationFn: async (_v: Record<string, unknown>) => ({ updateId: 'portal-upd-1', status: 'draft' }),
      });
      await mPortal.execute({
        sourceMeetingId: MEETING_ID,
        portalLinkId: PORTAL_LINK_ID,
        projectId: PROJECT_ID,
      });

      const mFollowup = state.client.getMutationCache().build(state.client, {
        mutationFn: async (_v: Record<string, unknown>) => ({ queued: 2 }),
      });
      await mFollowup.execute({ meetingId: MEETING_ID, epoch: 0, orgScope: 'acme' });
      await Promise.resolve();
    });

    // Inline hub reaches allDone and invalidates followup.replies.
    expect(container.querySelector('[data-testid="post-hub-all-done"]')).not.toBeNull();
    expect(state.invalidatedKeys.some((key) => JSON.stringify(key).includes('replies'))).toBe(true);

    // Header trigger reflects 0 remaining (all done) as well, and sticky flags survive MutationCache GC.
    await act(async () => {
      state.client.getMutationCache().clear();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="post-hub-all-done"]')).not.toBeNull();

    const hubTrigger = container.querySelector('[data-testid="post-meeting-hub-trigger"]');
    await act(async () => {
      clickNode(hubTrigger);
    });
    const hubSheet = container.querySelector('[data-testid="post-meeting-hub-sheet"]');
    expect(hubSheet?.querySelector('[data-testid="post-hub-all-done"]')).not.toBeNull();
  });

  it('keeps draft, voided, expired, declined, and stale eSign envelopes pending and marks active sent/in_progress/completed envelopes done', () => {
    state.modules = ['kernel', 'meetings', 'notes', 'sign'];
    const signInfo = {
      startedAt: '2026-12-20T02:00:00.000Z',
      createdAt: '2026-12-20T02:00:00.000Z',
      endedAt: '2026-12-20T02:45:00.000Z',
      recorderUserId: RECORDER_ID,
      companyName: 'Acme VN',
      orgMembers: [{ userId: RECORDER_ID, displayName: 'Chị Lan', email: 'lan@example.com' }],
      canEdit: true,
    };

    const renderWithEnvelope = (status: string, stale: boolean) => {
      state.client.clear();
      seedRichPublishedCache({ includeSecondaryHandoffs: false });
      state.client.setQueryData(
        qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }),
        makePublishedResults({
          items: [makeActionItem(CLEAN_ITEM_ID, { status: 'accepted', clean: false })],
        }),
      );
      state.client.setQueryData(qk(['notes', 'meetingHandoffState'], { meetingId: MEETING_ID }), {
        summaryNoteId: 'note-saved-1',
        summaryNoteRevision: 1,
        summaryNoteDocKind: 'note',
        summaryNoteSopStatus: null,
        summaryNoteReviewDueOn: null,
        actionItemTodos: [],
      });
      state.client.setQueryData(qk(['meetings', 'followup', 'replies'], { meetingId: MEETING_ID }), {
        recipients: [{ email: 'client@example.com', repliedAt: '2026-12-21T02:00:00.000Z' }],
      });
      state.client.setQueryData(qk(['meetings', 'minutesLink', 'list'], { meetingId: MEETING_ID }), {
        enabled: true,
        items: [{ id: 'ml-1', state: 'live' }],
      });
      state.client.setQueryData(qk(['meetings', 'minutesEsign', 'get'], {}), { enabled: true });
      state.client.setQueryData(
        qk(['sign', 'envelope', 'by_source'], { sourceKind: 'meeting_minutes', sourceIds: [MEETING_ID] }),
        {
          items: [
            {
              id: 'env-1',
              sourceId: MEETING_ID,
              status,
              stale,
              title: 'Biên bản họp',
              createdAt: '2026-12-20T03:00:00.000Z',
            },
          ],
        },
      );

      return renderToStaticMarkup(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingResults
              meetingId={MEETING_ID}
              slug="acme"
              visibility="attendees"
              title="Họp chốt kế hoạch quý 1"
              readers={[RECORDER_ID]}
              signInfo={signInfo}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    };

    for (const [status, stale] of [
      ['draft', false],
      ['voided', false],
      ['expired', false],
      ['declined', false],
      ['sent', true],
      ['completed', true],
    ] as const) {
      const html = renderWithEnvelope(status, stale);
      expect(html).not.toContain('data-testid="post-hub-all-done"');
      expect(html).toContain('data-testid="post-hub-action-minutes_esign"');
    }

    for (const status of ['sent', 'in_progress', 'completed'] as const) {
      const html = renderWithEnvelope(status, false);
      expect(html).toContain('data-testid="post-hub-all-done"');
    }
  });

  it('omits zalo_send when linked CRM parties have no direct Zalo OA thread and marks multi-party pay_promise done once one overdue party is paused', () => {
    state.modules = ['kernel', 'meetings', 'notes', 'crm', 'social', 'finance'];
    seedRichPublishedCache({ includeSecondaryHandoffs: false });
    state.client.setQueryData(
      qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }),
      makePublishedResults({
        items: [makeActionItem(CLEAN_ITEM_ID, { status: 'accepted', clean: false })],
      }),
    );
    state.client.setQueryData(qk(['notes', 'meetingHandoffState'], { meetingId: MEETING_ID }), {
      summaryNoteId: 'note-saved-1',
      summaryNoteRevision: 1,
      summaryNoteDocKind: 'note',
      summaryNoteSopStatus: null,
      summaryNoteReviewDueOn: null,
      actionItemTodos: [],
    });
    state.client.setQueryData(qk(['meetings', 'followup', 'replies'], { meetingId: MEETING_ID }), {
      recipients: [{ email: 'client@example.com', repliedAt: '2026-12-21T02:00:00.000Z' }],
    });
    state.client.setQueryData(qk(['meetings', 'minutesLink', 'list'], { meetingId: MEETING_ID }), {
      enabled: true,
      items: [{ id: 'ml-1', state: 'live' }],
    });
    // Linked party exists, but has NO direct zalo_oa conversations.
    state.client.setQueryData(qk(['meetings', 'links', 'list'], { meetingId: MEETING_ID }), [
      { id: 'lnk-1', kind: 'party', targetId: PARTY_ID, label: 'Công ty Minh Anh' },
    ]);
    state.client.setQueryData(qk(['crm', 'contacts', 'conversations'], { partyId: PARTY_ID }), []);
    // Two overdue parties linked, and recorder paused one of them through promisedOn.
    state.client.setQueryData(qk(['meetings', 'payPromise', 'check'], { meetingId: MEETING_ID }), {
      meetingId: MEETING_ID,
      parties: [
        { partyId: PARTY_ID, name: 'Công ty Minh Anh', pausedUntil: '2026-12-30' },
        { partyId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', name: 'Công ty An Khang', pausedUntil: null },
      ],
      proposal: {
        promisedOn: '2026-12-30',
        citedLine: 'Khách hẹn thanh toán trước 30/12',
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
      },
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <MeetingResults
            meetingId={MEETING_ID}
            slug="acme"
            visibility="attendees"
            title="Họp chốt kế hoạch quý 1"
            readers={[RECORDER_ID]}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).not.toContain('data-testid="post-hub-review-zalo_send"');
    expect(html).toContain('data-testid="post-hub-all-done"');
  });

  it('omits header PostMeetingHubTrigger when the hub model is empty', async () => {
    state.modules = ['kernel', 'meetings'];
    seedRichPublishedCache({ includeSecondaryHandoffs: false });
    state.client.setQueryData(
      qk(['meetings', 'get'], { meetingId: MEETING_ID }),
      makeMeetingDetail({ isRecorder: false }),
    );
    state.client.setQueryData(
      qk(['meetings', 'results', 'get'], { meetingId: MEETING_ID }),
      makePublishedResults({ isRecorder: false, items: [] }),
    );

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingDetailPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="post-meeting-hub-trigger"]')).toBeNull();
  });

  it('executes Tier 1 batch actions and excludes clean accepted items from personal to-dos when both are selected', async () => {
    seedRichPublishedCache({ includeSecondaryHandoffs: false });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingResults
              meetingId={MEETING_ID}
              slug="acme"
              visibility="attendees"
              title="Họp chốt kế hoạch quý 1"
              readers={[RECORDER_ID]}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const runBtn = container.querySelector('[data-testid="post-hub-batch-run"]');
    expect(runBtn).not.toBeNull();

    await act(async () => {
      clickNode(runBtn);
      await flushMicrotasks();
    });

    expect(state.acceptCleanCalls).toEqual([{ meetingId: MEETING_ID, confirmed: true }]);
    expect(state.fromMeetingSummaryCalls).toHaveLength(1);
    expect(state.fromMeetingSummaryCalls[0]).toMatchObject({ meetingId: MEETING_ID, includeHeldAt: true });
    // Overlap exclusion: CLEAN_ITEM_ID was accepted by acceptClean, so only MANUAL_ITEM_ID goes to personal to-dos.
    expect(state.fromMeetingActionItemCalls).toHaveLength(1);
    expect(state.fromMeetingActionItemCalls[0]?.itemIds).toEqual([MANUAL_ITEM_ID]);
  });

  it('mounts PostMeetingHubTrigger in MeetingDetailPage header across tabs, switches back to summary on anchor jump, and filters followup tab with default all', async () => {
    seedRichPublishedCache({ includeSecondaryHandoffs: true });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <MeetingDetailPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Header trigger sits beside Quick Share trigger.
    const hubTrigger = container.querySelector('[data-testid="post-meeting-hub-trigger"]');
    const quickShareTrigger = container.querySelector('[data-testid="meeting-quick-share-trigger"]');
    expect(hubTrigger).not.toBeNull();
    expect(quickShareTrigger).not.toBeNull();

    // Switch to Follow-up tab and verify 2-group filter defaults to 'all' (both groups visible).
    const followupTab = container.querySelector('[data-testid="meeting-detail-tab-followup"]');
    await act(async () => {
      clickNode(followupTab);
    });
    const followupPanel = container.querySelector('[data-testid="meeting-detail-panel-followup"]');
    const summaryPanel = container.querySelector('[data-testid="meeting-detail-panel-summary"]');
    expect(isHiddenNode(followupPanel)).toBe(false);
    expect(isHiddenNode(summaryPanel)).toBe(true);

    const followupAllBtn = container.querySelector('[data-testid="meeting-followup-filter-all"]');
    const followupAnalysisBtn = container.querySelector('[data-testid="meeting-followup-filter-analysis"]');
    const followupHistoryBtn = container.querySelector('[data-testid="meeting-followup-filter-history"]');
    const analysisGroup = container.querySelector('[data-testid="meeting-followup-group-analysis"]');
    const historyGroup = container.querySelector('[data-testid="meeting-followup-group-history"]');

    expect(followupAllBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(isHiddenNode(analysisGroup)).toBe(false);
    expect(isHiddenNode(historyGroup)).toBe(false);
    // WCAG heading-order: follow-up tab group headings are h2 under the h1 page title.
    expect(analysisGroup?.querySelector('h2')).not.toBeNull();
    expect(historyGroup?.querySelector('h2')).not.toBeNull();

    await act(async () => {
      clickNode(followupAnalysisBtn);
    });
    expect(followupAnalysisBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(isHiddenNode(analysisGroup)).toBe(false);
    expect(isHiddenNode(historyGroup)).toBe(true);

    await act(async () => {
      clickNode(followupHistoryBtn);
    });
    expect(followupHistoryBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(isHiddenNode(analysisGroup)).toBe(true);
    expect(isHiddenNode(historyGroup)).toBe(false);

    await act(async () => {
      clickNode(followupAllBtn);
    });
    expect(isHiddenNode(analysisGroup)).toBe(false);
    expect(isHiddenNode(historyGroup)).toBe(false);

    // Open header PostMeetingHubTrigger while still on Follow-up tab, jump to Deal update, and verify switch to summary + highlight.
    const dealAnchor = container.querySelector('[id="handoff-deal"]');
    expect(dealAnchor).not.toBeNull();
    const scrollSpy = vi.fn();
    (dealAnchor as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;

    await act(async () => {
      clickNode(hubTrigger);
    });
    const hubSheet = container.querySelector('[data-testid="post-meeting-hub-sheet"]');
    expect(hubSheet).not.toBeNull();
    const sheetDealBtn = hubSheet?.querySelector('[data-testid="post-hub-action-deal_update"]') ?? null;
    expect(sheetDealBtn).not.toBeNull();

    await act(async () => {
      clickNode(sheetDealBtn);
    });

    expect(isHiddenNode(container.querySelector('[data-testid="meeting-detail-panel-summary"]'))).toBe(false);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(dealAnchor?.getAttribute('data-hub-highlight')).toBe('true');

    // Regression: opening Quick Share from the hub for Email, switching to Link tab, closing, and
    // clicking Email again must reopen Quick Share on the Email tab (never stale Link tab).
    const inlineEmailBtn =
      container
        .querySelector('[data-testid="post-meeting-command-hub"]')
        ?.querySelector('[data-testid="post-hub-action-email_followup"]') ?? null;
    expect(inlineEmailBtn).not.toBeNull();
    await act(async () => {
      clickNode(inlineEmailBtn);
    });
    const quickShareSheet1 = container.querySelector('[data-testid="meeting-quick-share-sheet"]');
    expect(quickShareSheet1).not.toBeNull();
    expect(
      quickShareSheet1?.querySelector('[data-testid="quick-share-tab-email"]')?.getAttribute('aria-selected'),
    ).toBe('true');

    // Switch to Link tab inside Quick Share, then close.
    const linkTab1 = quickShareSheet1?.querySelector('[data-testid="quick-share-tab-link"]') ?? null;
    expect(linkTab1).not.toBeNull();
    await act(async () => {
      clickNode(linkTab1);
    });
    expect(linkTab1?.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      state.sheetOnOpenChange?.(false);
    });
    expect(container.querySelector('[data-testid="meeting-quick-share-sheet"]')).toBeNull();

    // Click Email follow-up from the hub a second time: sheet must open back on Email tab.
    await act(async () => {
      clickNode(inlineEmailBtn);
    });
    const quickShareSheet2 = container.querySelector('[data-testid="meeting-quick-share-sheet"]');
    expect(quickShareSheet2).not.toBeNull();
    expect(
      quickShareSheet2?.querySelector('[data-testid="quick-share-tab-email"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(
      quickShareSheet2?.querySelector('[data-testid="quick-share-tab-link"]')?.getAttribute('aria-selected'),
    ).toBe('false');
  });

  it('enforces reduced-motion CSS safety, zero em dashes across touched files, and Vy single Q&A rule', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const cssPath = resolve(here, '../src/styles/meetings-detail-ux.css');
    const resultsPath = resolve(here, '../src/components/meeting-results.tsx');
    const detailPath = resolve(here, '../src/routes/meeting-detail.tsx');
    const testPath = resolve(here, './meeting-detail-overhaul.test.tsx');

    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('.meetings-results-zone + .meetings-results-zone');
    expect(css).toContain('.meetings-handoff-group[data-has-visible="true"]:not([hidden])');
    expect(css).toContain('[data-hub-highlight="true"]');
    expect(css).toContain('@keyframes meetings-hub-anchor-pulse');
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: no-preference\)[\s\S]*\[data-hub-highlight="true"\][\s\S]*animation: meetings-hub-anchor-pulse/,
    );
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\), \(forced-colors: active\)[\s\S]*\[data-hub-highlight="true"\][\s\S]*animation: none;/,
    );

    const coworkerChatRe = /Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/u;
    for (const filePath of [cssPath, resultsPath, detailPath, testPath]) {
      const content = readFileSync(filePath, 'utf8');
      expect(content).not.toContain('\u2014');
      if (filePath !== testPath) {
        expect(content).not.toMatch(coworkerChatRe);
      }
    }
  });
});
