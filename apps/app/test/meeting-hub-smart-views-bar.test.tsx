// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingListItem } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  MEETING_HUB_SAVED_VIEWS_MAX,
  MEETING_HUB_VIEWS_STORAGE_PREFIX,
  MEETING_SMART_CHIPS,
  buildFilteredReelSelection,
  computeSmartChipCounts,
  type MeetingHubSavedView,
} from '../src/lib/meeting-hub-views.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const PARTY_ID = '00000000-0000-4000-8000-0000000000a1';
const PROJECT_ID = '00000000-0000-4000-8000-0000000000b1';

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'acme',
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  userId: '11111111-1111-4111-8111-111111111111' as string | null,
  meetings: [] as MeetingListItem[],
  navigateCalls: [] as Array<Record<string, unknown>>,
  fetchedRoutes: [] as string[],
}));

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, createElement, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return createElement(PopoverCtx.Provider, { value: { open: isOpen, setOpen } }, children);
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: {
      render?: ReactElement;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (render && isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return createElement('button', { type: 'button', ...rest, onClick }, children);
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(PopoverCtx);
      if (!ctx.open) return null;
      return createElement('div', { 'data-slot': 'popover-content', ...rest }, children);
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      createElement('div', { 'data-slot': 'popover-title', ...rest }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              mockState.fetchedRoutes.push(route);
              if (route === 'org.get') return { role: mockState.role, members: [] };
              if (route === 'me.get') return mockState.userId ? { userId: mockState.userId } : {};
              if (route === 'meetings.list') return mockState.meetings;
              if (route === 'meetings.sample.status') return { dismissed: true };
              if (route === 'meetings.today.facts') return { enabled: false, totalMinutes: 0, items: [] };
              if (route === 'meetings.agenda.list') return { enabled: false, events: [] };
              if (route === 'meetings.actionItems.openList') {
                return {
                  rows: [],
                  hasMore: false,
                  totalOpen: 0,
                  overdueCount: 0,
                  partyOptions: [],
                  dealOptions: [],
                  projectOptions: [],
                };
              }
              if (route === 'meetingPlatform.recordings') return [];
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'projects', 'meetings'] }) }));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: mockState.slug }),
    useNavigate: () => (opts: Record<string, unknown>) => {
      mockState.navigateCalls.push(opts);
    },
    Link: ({
      children,
      to,
      params,
      ...rest
    }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingHubSmartViewsBar } = await import('../src/components/meeting-hub-smart-views-bar.tsx');
const { MeetingsPage } = await import('../src/routes/meetings.tsx');

function makeUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makeMeeting(over: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: makeUuid(1),
    title: 'Họp khách hàng Hoa Sen',
    language: 'vi',
    visibility: 'org',
    status: 'ready',
    recorderUserId: USER_A,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-06-01',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 2,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    labels: [],
    links: [],
    openActionCount: 0,
    ...over,
  };
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function typeInput(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function installMemoryLocalStorage(): { map: Map<string, string>; restore: () => void } {
  const map = new Map<string, string>();
  const saved = (globalThis as { localStorage?: unknown }).localStorage;
  const fakeStorage = {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
  (globalThis as unknown as { localStorage: typeof fakeStorage }).localStorage = fakeStorage;
  return {
    map,
    restore: () => {
      if (saved !== undefined) (globalThis as { localStorage?: unknown }).localStorage = saved;
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    },
  };
}

function seedHub(items: MeetingListItem[], role: 'owner' | 'admin' | 'member' | 'viewer' = 'owner'): void {
  mockState.role = role;
  mockState.meetings = items;
  mockState.client.setQueryData(['org', 'get'], { role, members: [] });
  mockState.client.setQueryData(['me', 'get'], { userId: USER_A });
  mockState.client.setQueryData(['meetings', 'list', { limit: 200 }], items);
  mockState.client.setQueryData(['meetings', 'sample', 'status'], { dismissed: true });
  mockState.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], { enabled: false, events: [] });
  mockState.client.setQueryData(['meetingPlatform', 'recordings'], []);
}

describe('MeetingHubSmartViewsBar standalone rendering, viewer gating & a11y (#12523)', () => {
  it('renders all 9 Vietnamese smart chips, accessible 44px touch classes, zero em dashes, and no default Badge variant', () => {
    const items = [
      makeMeeting({
        id: makeUuid(1),
        recorderUserId: USER_A,
        openActionCount: 4,
        links: [{ kind: 'party', id: PARTY_ID, name: 'Hoa Sen' }],
      }),
      makeMeeting({
        id: makeUuid(2),
        recorderUserId: USER_B,
        status: 'error',
        openActionCount: 1,
        links: [],
      }),
    ];
    const counts = computeSmartChipCounts(items, { currentUserId: USER_A });
    const selection = buildFilteredReelSelection(items);

    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingHubSmartViewsBar
          activeChip="all"
          counts={counts}
          onSelectChip={() => undefined}
          groupBy="none"
          onGroupByChange={() => undefined}
          savedViews={[]}
          activeSavedViewId={null}
          canSaveViews
          onSaveView={() => ({ ok: false, reason: 'empty_name', views: [] })}
          onApplySavedView={() => undefined}
          onDeleteSavedView={() => ({ ok: true, views: [] })}
          canCompileReel
          reelSelection={selection}
          onCompileFilteredReel={() => undefined}
        />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="meetings-smart-views-bar"');
    for (const chip of MEETING_SMART_CHIPS) {
      expect(html).toContain(`data-testid="meetings-smart-chip-${chip}"`);
      expect(html).toContain(`data-testid="meetings-smart-chip-count-${chip}"`);
    }
    expect(html).toContain('Tất cả');
    expect(html).toContain('Của tôi');
    expect(html).toContain('Có việc cần làm');
    expect(html).toContain('Cần theo sát');
    expect(html).toContain('Cần kiểm tra');
    expect(html).toContain('Gắn CRM');
    expect(html).toContain('Gắn Dự án');
    expect(html).toContain('Chưa gắn hồ sơ');
    expect(html).toContain('Audio sắp hết hạn');
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="meetings-compile-filtered-reel"');
    expect(html).toContain('Tạo tuyển tập (2)');
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('data-slot="badge" data-variant="default"');
    // Vy remains sole conversational interface; never add coworker chat buttons.
    expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/u);
  });

  it('strictly hides Compile Filtered Reel CTA for viewer role and disables it when 0 meetings match', () => {
    const emptySelection = buildFilteredReelSelection([]);
    const counts = computeSmartChipCounts([]);

    const viewerHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingHubSmartViewsBar
          activeChip="all"
          counts={counts}
          onSelectChip={() => undefined}
          groupBy="none"
          onGroupByChange={() => undefined}
          savedViews={[]}
          activeSavedViewId={null}
          canSaveViews
          onSaveView={() => ({ ok: false, reason: 'empty_name', views: [] })}
          onApplySavedView={() => undefined}
          onDeleteSavedView={() => ({ ok: true, views: [] })}
          canCompileReel={false}
          reelSelection={buildFilteredReelSelection([makeMeeting()])}
          onCompileFilteredReel={() => undefined}
        />
      </IntlProvider>,
    );
    expect(viewerHtml).not.toContain('data-testid="meetings-compile-filtered-reel"');

    const emptyNonViewerHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <MeetingHubSmartViewsBar
          activeChip="all"
          counts={counts}
          onSelectChip={() => undefined}
          groupBy="none"
          onGroupByChange={() => undefined}
          savedViews={[]}
          activeSavedViewId={null}
          canSaveViews
          onSaveView={() => ({ ok: false, reason: 'empty_name', views: [] })}
          onApplySavedView={() => undefined}
          onDeleteSavedView={() => ({ ok: true, views: [] })}
          canCompileReel
          reelSelection={emptySelection}
          onCompileFilteredReel={() => undefined}
        />
      </IntlProvider>,
    );
    expect(emptyNonViewerHtml).toContain('data-testid="meetings-compile-filtered-reel"');
    expect(emptyNonViewerHtml).toContain('disabled=""');
  });

  it('shows limit warning and disables saving when 8 Saved Views already exist', async () => {
    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const eightViews: MeetingHubSavedView[] = Array.from({ length: MEETING_HUB_SAVED_VIEWS_MAX }, (_, idx) => ({
        id: `v-${idx + 1}`,
        name: `Chế độ ${idx + 1}`,
        chip: 'all',
        groupBy: 'none',
        filters: {},
        createdAt: '2026-12-24T00:00:00.000Z',
      }));

      await act(async () => {
        root.render(
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingHubSmartViewsBar
              activeChip="all"
              counts={computeSmartChipCounts([])}
              onSelectChip={() => undefined}
              groupBy="none"
              onGroupByChange={() => undefined}
              savedViews={eightViews}
              activeSavedViewId={null}
              canSaveViews
              onSaveView={() => ({ ok: false, reason: 'limit_reached', views: eightViews })}
              onApplySavedView={() => undefined}
              onDeleteSavedView={() => ({ ok: true, views: [] })}
              canCompileReel
              reelSelection={buildFilteredReelSelection([])}
              onCompileFilteredReel={() => undefined}
            />
          </IntlProvider>,
        );
      });

      const trigger = container.querySelector('[data-testid="meetings-save-view-trigger"]');
      expect(trigger).not.toBeNull();
      await act(async () => {
        if (trigger) clickNode(trigger);
      });

      expect(container.querySelector('[data-testid="meetings-save-view-limit-warning"]')).not.toBeNull();
      const submitBtn = container.querySelector('[data-testid="meetings-save-view-submit"]');
      expect(submitBtn?.getAttribute('disabled')).not.toBeNull();
    } finally {
      await domHarness.teardownScopedDom();
    }
  });
});

describe('MeetingsPage Smart Views integration: chips, grouping, Saved Views CRUD, and 50-capped Reel CTA (#12523)', () => {
  const domHarness = createScopedDomHarness();
  let storageCleanup: (() => void) | null = null;
  let storageMap: Map<string, string> = new Map();

  beforeEach(() => {
    mockState.client.clear();
    mockState.slug = 'acme';
    mockState.role = 'owner';
    mockState.userId = USER_A;
    mockState.navigateCalls = [];
    mockState.fetchedRoutes = [];
    const installed = installMemoryLocalStorage();
    storageMap = installed.map;
    storageCleanup = installed.restore;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    storageCleanup?.();
    storageCleanup = null;
  });

  it('filters by smart chips, switches grouping, saves/applies/deletes views in org+user localStorage, and compiles filtered reel', async () => {
    const todayIso = new Date().toISOString();
    const oldIso = '2025-05-01T02:00:00.000Z';
    const items = [
      makeMeeting({
        id: makeUuid(1),
        title: 'Họp CRM Hoa Sen',
        recorderUserId: USER_A,
        openActionCount: 4,
        startedAt: todayIso,
        links: [{ kind: 'party', id: PARTY_ID, name: 'Hoa Sen' }],
      }),
      makeMeeting({
        id: makeUuid(2),
        title: 'Họp Dự án ERP',
        recorderUserId: USER_B,
        openActionCount: 0,
        startedAt: oldIso,
        createdAt: oldIso,
        links: [{ kind: 'project', id: PROJECT_ID, name: 'ERP 2026' }],
      }),
      makeMeeting({
        id: makeUuid(3),
        title: 'Họp lỗi cần kiểm tra',
        recorderUserId: USER_A,
        status: 'error',
        openActionCount: 1,
        startedAt: todayIso,
        links: [],
      }),
    ];
    seedHub(items, 'member');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Zero extra RPCs beyond standard hub list
    expect(mockState.fetchedRoutes).not.toContain('meetings.today.facts');
    expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(3);

    // Open the unified Filter & Group popover to access smart chips, grouping, saved views, and reel CTA
    const openFilterPopover = async () => {
      const trigger = container.querySelector('[data-testid="meetings-filter-trigger"]');
      expect(trigger).not.toBeNull();
      await act(async () => {
        if (trigger) clickNode(trigger);
      });
    };
    await openFilterPopover();

    // Click linked_crm chip -> filters to 1 row
    const crmChip = container.querySelector('[data-testid="meetings-smart-chip-linked_crm"]');
    expect(crmChip?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      if (crmChip) clickNode(crmChip);
    });
    expect(crmChip?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-row"]')?.textContent).toContain('Họp CRM Hoa Sen');

    // Switch grouping to link_status
    const groupLinkBtn = container.querySelector('[data-testid="meetings-group-by-link_status"]');
    await act(async () => {
      if (groupLinkBtn) clickNode(groupLinkBtn);
    });
    expect(container.querySelector('[data-testid="meetings-grouped-list"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meetings-group-linked"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meetings-group-unlinked"]')).toBeNull();

    // Save current view directly inside the unified Filter & Group popover
    const nameInput = container.querySelector('[data-testid="meetings-save-view-name-input"]');
    expect(nameInput).not.toBeNull();
    await act(async () => {
      if (nameInput) typeInput(nameInput, 'CRM ưu tiên');
    });
    const form = container.querySelector('[data-testid="meetings-save-view-form"]');
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    const storageKey = `${MEETING_HUB_VIEWS_STORAGE_PREFIX}acme:${USER_A}`;
    expect(storageMap.has(storageKey)).toBe(true);
    const storedViews = JSON.parse(storageMap.get(storageKey) ?? '[]') as Array<{ id: string; name: string }>;
    expect(storedViews).toHaveLength(1);
    expect(storedViews[0]?.name).toBe('CRM ưu tiên');
    const savedViewId = storedViews[0]!.id;

    // Reset back to All & no grouping
    const allChip = container.querySelector('[data-testid="meetings-smart-chip-all"]');
    const noGroupBtn = container.querySelector('[data-testid="meetings-group-by-none"]');
    await act(async () => {
      if (allChip) clickNode(allChip);
      if (noGroupBtn) clickNode(noGroupBtn);
    });
    expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(3);
    expect(container.querySelector('[data-testid="meetings-grouped-list"]')).toBeNull();

    // Re-apply Saved View -> restores linked_crm + link_status grouping and closes popover
    const applyBtn = container.querySelector(`[data-testid="meetings-saved-view-apply-${savedViewId}"]`);
    expect(applyBtn).not.toBeNull();
    await act(async () => {
      if (applyBtn) clickNode(applyBtn);
    });
    expect(container.querySelectorAll('[data-testid="meeting-row"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="meetings-group-linked"]')).not.toBeNull();

    // Reopen popover to verify active pressed state, compile filtered reel, and delete saved view
    await openFilterPopover();
    expect(container.querySelector(`[data-testid="meetings-saved-view-apply-${savedViewId}"]`)?.getAttribute('aria-pressed')).toBe('true');

    // Click Compile Filtered Reel CTA -> navigates to /$slug/meetings/reel with filtered ID
    const reelBtn = container.querySelector('[data-testid="meetings-compile-filtered-reel"]');
    expect(reelBtn).not.toBeNull();
    await act(async () => {
      if (reelBtn) clickNode(reelBtn);
    });
    expect(mockState.navigateCalls).toHaveLength(1);
    expect(mockState.navigateCalls[0]).toEqual({
      to: '/$slug/meetings/reel',
      params: { slug: 'acme' },
      search: { meetingIds: makeUuid(1) },
    });

    // Delete Saved View (reopen popover since clicking reel closes it)
    await openFilterPopover();
    const deleteBtn = container.querySelector(`[data-testid="meetings-saved-view-delete-${savedViewId}"]`);
    expect(deleteBtn).not.toBeNull();
    await act(async () => {
      if (deleteBtn) clickNode(deleteBtn);
    });
    expect(container.querySelector('[data-testid="meetings-saved-views-list"]')).toBeNull();
    expect(storageMap.has(storageKey)).toBe(false);
  });

  it('caps Compile Filtered Reel navigation at 50 meeting IDs and hides CTA completely for viewer role', async () => {
    const sixtyMeetings = Array.from({ length: 60 }, (_, i) =>
      makeMeeting({ id: makeUuid(i + 1), title: `Cuộc họp ${i + 1}` }),
    );
    seedHub(sixtyMeetings, 'owner');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const filterTrigger = container.querySelector('[data-testid="meetings-filter-trigger"]');
    expect(filterTrigger).not.toBeNull();
    await act(async () => {
      if (filterTrigger) clickNode(filterTrigger);
    });
    const reelBtn = container.querySelector('[data-testid="meetings-compile-filtered-reel"]');
    expect(reelBtn?.textContent).toContain('50/60');
    await act(async () => {
      if (reelBtn) clickNode(reelBtn);
    });
    expect(mockState.navigateCalls).toHaveLength(1);
    const sentIds = String((mockState.navigateCalls[0]?.search as { meetingIds?: string })?.meetingIds ?? '').split(',');
    expect(sentIds).toHaveLength(50);

    // Switch role to viewer and open popover -> CTA must disappear completely
    seedHub(sixtyMeetings, 'viewer');
    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    if (filterTrigger) {
      await act(async () => {
        clickNode(filterTrigger);
      });
    }
    expect(container.querySelector('[data-testid="meetings-compile-filtered-reel"]')).toBeNull();
  });
});
