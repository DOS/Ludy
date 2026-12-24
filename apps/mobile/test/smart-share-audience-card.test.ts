// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral component tests for Mobile <SmartShareAudienceCard /> (Issue #12525, ADR-0047 Safe):
// viewer 0-RPC gate, unpublished/tainted gate, 100% offline/AI-off native Share & Copy,
// redaction warning alert banner, and session/epoch/scope fencing on org/account switches.

import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  REDACTION_MARK_BY_KIND,
  type MeetingActionItem,
  type MeetingResults,
  type OrgMemberSummary,
  type ResolvedMeetingLink,
} from '../src/screens/meetings/model.ts';

type Cleanup = (() => void) | void;

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: Cleanup;
}

interface PendingEffect {
  idx: number;
  effect: () => Cleanup;
  deps: readonly unknown[] | undefined;
}

interface MemoRecord {
  deps: readonly unknown[] | undefined;
  value: unknown;
}

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const hookDriver = vi.hoisted(() => ({
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  memos: [] as MemoRecord[],
  memoCursor: 0,
  effects: [] as EffectRecord[],
  effectCursor: 0,
  pendingEffects: [] as PendingEffect[],
  dirty: false,
}));

const queryHarness = vi.hoisted(() => ({
  registered: [] as RegisteredQuery[],
  linksData: undefined as readonly ResolvedMeetingLink[] | undefined,
  rawLinksResponse: [] as Array<{
    id: string;
    meetingId: string;
    kind: 'party' | 'deal' | 'project' | 'calendar_event';
    targetId: string;
    label: string | null;
    createdBy: string;
    createdAt: string;
  }>,
  dealsById: {} as Record<string, { title?: string; partyName?: string }>,
  projectsById: {} as Record<string, { name?: string }>,
  isPending: false,
  isError: false,
  refetchCalls: 0,
  linksListCalls: [] as Array<{ meetingId: string }>,
  cacheListeners: new Set<(event: unknown) => void>(),
  invalidatedKeys: [] as Array<readonly unknown[]>,
  removedKeys: [] as Array<readonly unknown[]>,
  setDataCalls: [] as Array<{ key: readonly unknown[]; data: unknown }>,
}));

const runtimeHarness = vi.hoisted(() => ({
  epoch: 1,
  sessionState: {
    status: 'active',
    serverUrl: 'https://api.example.test',
    orgSlug: 'org-alpha',
  } as SessionState,
  boundUserId: '11111111-1111-4111-8111-111111111111' as string | null,
  listeners: new Set<() => void>(),
  reportKernelError: vi.fn(),
}));

const stub = vi.hoisted(() => {
  const mk = (name: string) => {
    const fn = () => null;
    Object.defineProperty(fn, 'name', { value: name });
    return fn;
  };
  return {
    View: mk('View'),
    Text: mk('Text'),
    Badge: mk('Badge'),
    Banner: mk('Banner'),
    Body: mk('Body'),
    ChoiceChip: mk('ChoiceChip'),
    PrimaryButton: mk('PrimaryButton'),
    SecondaryButton: mk('SecondaryButton'),
    SectionHeading: mk('SectionHeading'),
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookDriver.states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          hookDriver.states[idx] = resolved;
          hookDriver.dirty = true;
        }
      };
      return [hookDriver.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs[idx] = { current: initial };
      }
      return hookDriver.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = hookDriver.memoCursor++;
      const prev = hookDriver.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        hookDriver.memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useEffect: (effect: () => Cleanup, deps?: readonly unknown[]) => {
      const idx = hookDriver.effectCursor++;
      const prev = hookDriver.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookDriver.pendingEffects.push({ idx, effect, deps });
      }
    },
  };
});

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    getQueryCache: () => ({
      subscribe: (listener: (event: unknown) => void) => {
        queryHarness.cacheListeners.add(listener);
        return () => {
          queryHarness.cacheListeners.delete(listener);
        };
      },
    }),
    invalidateQueries: async (opts: { queryKey: readonly unknown[] }) => {
      queryHarness.invalidatedKeys.push(opts.queryKey);
    },
    removeQueries: (opts: { queryKey: readonly unknown[] }) => {
      queryHarness.removedKeys.push(opts.queryKey);
    },
    setQueryData: (key: readonly unknown[], data: unknown) => {
      queryHarness.setDataCalls.push({ key, data });
    },
  }),
  useQuery: (opts: {
    queryKey: readonly unknown[];
    queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
    enabled?: boolean;
  }) => {
    queryHarness.registered.push({
      queryKey: opts.queryKey,
      queryFn: opts.queryFn,
      enabled: opts.enabled !== false,
    });
    return {
      data: queryHarness.linksData,
      isPending: queryHarness.isPending,
      isFetching: queryHarness.isPending,
      isError: queryHarness.isError,
      error: queryHarness.isError ? new Error('network') : null,
      refetch: async () => {
        queryHarness.refetchCalls += 1;
        return { data: queryHarness.linksData };
      },
    };
  },
}));

vi.mock('react-native', () => ({
  Clipboard: { setString: vi.fn() },
  Share: {
    share: vi.fn(async () => ({ action: 'sharedAction' })),
    sharedAction: 'sharedAction',
    dismissedAction: 'dismissedAction',
  },
  Text: stub.Text,
  View: stub.View,
}));

vi.mock('../src/runtime.ts', () => ({
  clientFor: () => ({
    meetings: {
      links: {
        list: async (input: { meetingId: string }) => {
          queryHarness.linksListCalls.push(input);
          return queryHarness.rawLinksResponse ?? [];
        },
      },
    },
    crm: {
      deals: {
        get: async (input: { dealId: string }) => queryHarness.dealsById?.[input.dealId] ?? null,
      },
    },
    projects: {
      get: async (input: { id: string }) => queryHarness.projectsById?.[input.id] ?? null,
    },
  }),
  meetingsCache: {
    epoch: () => runtimeHarness.epoch,
  },
  session: {
    state: () => runtimeHarness.sessionState,
    boundUserId: () => runtimeHarness.boundUserId,
    subscribe: (listener: () => void) => {
      runtimeHarness.listeners.add(listener);
      return () => {
        runtimeHarness.listeners.delete(listener);
      };
    },
    reportKernelError: (err: unknown) => runtimeHarness.reportKernelError(err),
  },
}));

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stub.Badge,
  Banner: stub.Banner,
  Body: stub.Body,
  ChoiceChip: stub.ChoiceChip,
  PrimaryButton: stub.PrimaryButton,
  SecondaryButton: stub.SecondaryButton,
  SectionHeading: stub.SectionHeading,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>({}, { get: () => ({}) }),
  usePalette: () => ({
    background: '#fff',
    surface: '#f8f9fa',
    border: '#d0d7de',
    text: '#111827',
    muted: '#6b7280',
    primary: '#2563eb',
    primaryText: '#fff',
    danger: '#dc2626',
    warning: '#d97706',
    warningBg: '#fef3c7',
    success: '#16a34a',
  }),
}));

const { SmartShareAudienceCard } = await import('../src/screens/meetings/SmartShareAudienceCard.tsx');

const MEETING_ID = '00000000-0000-4000-8000-000000012525';
const USER_AN = '11111111-1111-4111-8111-111111111111';
const USER_BINH = '22222222-2222-4222-8222-222222222222';
const PARTY_ID = '33333333-3333-4333-8333-333333333333';

const ORG_MEMBERS = [
  { userId: USER_AN, displayName: 'Nguyễn Văn An', email: 'an@example.com' },
  { userId: USER_BINH, displayName: 'Trần Thị Bình', email: 'binh@example.com' },
] as unknown as OrgMemberSummary[];

function makePublishedResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    draft: {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      feature: 'meetings.summary',
      stage: 'draft',
      summary: 'DRAFT_NEVER_LEAK',
      decisions: ['DRAFT_DECISION'],
      tainted: true,
    },
    published: {
      id: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
      feature: 'meetings.summary',
      stage: 'published',
      summary: 'Chốt tiến độ dự án với khách hàng. Liên hệ an@example.com hoặc 0912 345 678.',
      decisions: ['Bàn giao đợt 1 ngày 30/12'],
      tainted: false,
    },
    items: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        stage: 'published',
        status: 'suggested',
        title: 'Gửi hợp đồng',
        who: 'An',
        whoUserId: USER_AN,
        when: 'Thứ Sáu',
        whenDate: '2026-12-26',
        transcriptSeconds: 10,
        flags: [],
        tainted: false,
        taskId: null,
        positions: [],
        clean: true,
        suggestion: null,
      } as unknown as MeetingActionItem,
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  } as unknown as MeetingResults;
}

function resetHooks(): void {
  for (const eff of hookDriver.effects) {
    eff.cleanup?.();
  }
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;
}

function renderCard(props: Parameters<typeof SmartShareAudienceCard>[0]): ReactNode {
  let tree: ReactNode = null;
  for (let pass = 0; pass < 8; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    queryHarness.registered = [];

    tree = SmartShareAudienceCard(props);

    const pending = hookDriver.pendingEffects.splice(0);
    for (const item of pending) {
      hookDriver.effects[item.idx]?.cleanup?.();
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
    if (!hookDriver.dirty) break;
  }
  return tree;
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    findElements(el.props['children'] as ReactNode, predicate, out);
  }
  return out;
}

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof props['label'] === 'string') parts.push(props['label']);
    if (props['children'] !== undefined) parts.push(collectText(props['children'] as ReactNode));
    return parts.join(' ');
  }
  return '';
}

describe('<SmartShareAudienceCard /> (#12525)', () => {
  beforeEach(() => {
    resetHooks();
    runtimeHarness.epoch = 1;
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
    } as SessionState;
    runtimeHarness.boundUserId = USER_AN;
    runtimeHarness.listeners.clear();
    runtimeHarness.reportKernelError.mockReset();
    queryHarness.registered = [];
    queryHarness.linksListCalls = [];
    queryHarness.rawLinksResponse = [];
    queryHarness.dealsById = {};
    queryHarness.projectsById = {};
    queryHarness.isPending = false;
    queryHarness.isError = false;
    queryHarness.refetchCalls = 0;
    queryHarness.cacheListeners.clear();
    queryHarness.invalidatedKeys = [];
    queryHarness.removedKeys = [];
    queryHarness.setDataCalls = [];
    queryHarness.linksData = [
      {
        id: 'link-1',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_ID,
        displayName: 'Công ty Minh Anh',
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
    ];
  });

  afterEach(() => {
    resetHooks();
  });

  function baseProps(
    over: Partial<Parameters<typeof SmartShareAudienceCard>[0]> = {},
  ): Parameters<typeof SmartShareAudienceCard>[0] {
    return {
      meetingId: MEETING_ID,
      meetingTitle: 'Họp khách hàng',
      meetingVisibility: 'attendees',
      heldAtLabel: '24/12/2026',
      results: makePublishedResults(),
      readers: [USER_AN, USER_BINH],
      orgMembers: ORG_MEMBERS,
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
      userId: USER_AN,
      role: 'owner',
      locale: 'vi',
      isReadOnly: false,
      hasLiveDetail: true,
      ...over,
    };
  }

  it('returns null for viewer role with links query disabled (0 RPC calls)', () => {
    const tree = renderCard(baseProps({ role: 'viewer' }));
    expect(tree).toBeNull();
    expect(queryHarness.registered).toHaveLength(1);
    expect(queryHarness.registered[0]?.enabled).toBe(false);
  });

  it('returns null for draft-only and tainted published minutes with 0 RPC calls', () => {
    const draftTree = renderCard(baseProps({ results: makePublishedResults({ published: null }) }));
    expect(draftTree).toBeNull();
    expect(queryHarness.registered[0]?.enabled).toBe(false);

    resetHooks();
    const taintedTree = renderCard(
      baseProps({
        results: makePublishedResults({
          published: { ...makePublishedResults().published!, tainted: true },
        }),
      }),
    );
    expect(taintedTree).toBeNull();
    expect(queryHarness.registered[0]?.enabled).toBe(false);
  });

  it('works 100% offline (isReadOnly: true) with Share.share and Copy via explicit taps', async () => {
    const shareCalls: Array<{ title?: string; message: string }> = [];
    const copyCalls: string[] = [];
    const sharePort: SharePort = {
      shareText: async (input) => {
        shareCalls.push(input);
        return 'shared';
      },
      copyText: async (text) => {
        copyCalls.push(text);
        return true;
      },
    };

    const props = baseProps({
      isReadOnly: true,
      meetingTitle: 'Họp chốt hợp đồng an@example.com 0912 345 678 portal.example.com',
      sharePort,
    });
    let tree = renderCard(props);

    // Offline disables network links fetch while still rendering card and readers/cached links.
    expect(queryHarness.registered[0]?.enabled).toBe(false);
    const fullText = collectText(tree);
    expect(fullText).toContain('Chia sẻ thông minh sau họp');
    expect(fullText).toContain('Công ty Minh Anh');
    expect(fullText).not.toContain('DRAFT_NEVER_LEAK');
    expect(fullText).not.toContain('an@example.com');
    expect(fullText).not.toContain('0912 345 678');

    // Never auto-shares on mount.
    expect(shareCalls).toHaveLength(0);
    expect(copyCalls).toHaveLength(0);

    // Tap Native Share explicitly; external format scrubs both message and share title.
    const shareBtn = findElements(
      tree,
      (el) => el.type === stub.PrimaryButton && el.props['label'] === 'Chia sẻ qua ứng dụng',
    )[0];
    expect(shareBtn).toBeDefined();
    await (shareBtn!.props['onPress'] as () => Promise<void>)();
    tree = renderCard(props);
    expect(shareCalls).toHaveLength(1);
    expect(shareCalls[0]?.message).not.toContain('an@example.com');
    expect(shareCalls[0]?.title).toContain('Họp chốt hợp đồng');
    expect(shareCalls[0]?.title).not.toContain('an@example.com');
    expect(shareCalls[0]?.title).not.toContain('0912 345 678');
    expect(shareCalls[0]?.title).not.toContain('portal.example.com');
    expect(collectText(tree)).toContain('Đã mở bảng chia sẻ của thiết bị.');

    // Tap Copy explicitly.
    const copyBtn = findElements(
      tree,
      (el) => el.type === stub.SecondaryButton && el.props['label'] === 'Sao chép nội dung',
    )[0];
    expect(copyBtn).toBeDefined();
    await (copyBtn!.props['onPress'] as () => Promise<void>)();
    tree = renderCard(props);
    expect(copyCalls).toHaveLength(1);
    expect(collectText(tree)).toContain('Đã sao chép nội dung vào bộ nhớ tạm.');
  });

  it('displays assertive warn banner when REDACTION_MARK_BY_KIND markers exist', () => {
    const tree = renderCard(
      baseProps({
        results: makePublishedResults({
          published: {
            ...makePublishedResults().published!,
            summary: `Nội dung chứa ${REDACTION_MARK_BY_KIND.national_id} cần kiểm tra.`,
          },
        }),
      }),
    );

    const warnBanners = findElements(
      tree,
      (el) => el.type === stub.Banner && el.props['tone'] === 'warn',
    );
    expect(warnBanners.length).toBeGreaterThanOrEqual(1);
    expect(warnBanners[0]?.props['accessibilityRole']).toBe('alert');
    expect(warnBanners[0]?.props['accessibilityLiveRegion']).toBe('assertive');
    expect(collectText(warnBanners[0])).toContain(REDACTION_MARK_BY_KIND.national_id);
  });

  it('fences in-flight share/copy and resets audience selection on epoch bump / session.subscribe org switch', async () => {
    let resolveShare!: (val: 'shared' | 'dismissed' | 'unavailable') => void;
    const sharePort: SharePort = {
      shareText: () =>
        new Promise((res) => {
          resolveShare = res;
        }),
      copyText: async () => true,
    };

    const props = baseProps({ sharePort });
    let tree = renderCard(props);

    // Select an audience chip first.
    const partyChip = findElements(
      tree,
      (el) => el.type === stub.ChoiceChip && String(el.props['label']).includes('Công ty Minh Anh'),
    )[0];
    expect(partyChip).toBeDefined();
    (partyChip!.props['onPress'] as () => void)();
    tree = renderCard(props);
    expect(collectText(tree)).toContain('Xin chào Công ty Minh Anh,');

    // Start async native share.
    const shareBtn = findElements(
      tree,
      (el) => el.type === stub.PrimaryButton && el.props['label'] === 'Chia sẻ qua ứng dụng',
    )[0];
    const inFlight = (shareBtn!.props['onPress'] as () => Promise<void>)();

    // Simulate org switch + epoch bump via session.subscribe before share resolves.
    runtimeHarness.epoch += 1;
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-beta',
    } as SessionState;
    for (const listener of runtimeHarness.listeners) listener();

    resolveShare('shared');
    await inFlight;
    tree = renderCard(props);

    // Stale share feedback must be suppressed AND selected audience chip reset!
    const textAfterSwitch = collectText(tree);
    expect(textAfterSwitch).not.toContain('Đã mở bảng chia sẻ của thiết bị.');
    expect(textAfterSwitch).not.toContain('Xin chào Công ty Minh Anh,');
  });

  it('keeps independent share and copy sequences so overlapping copy never jams share busy state', async () => {
    let resolveShare!: (val: 'shared' | 'dismissed' | 'unavailable') => void;
    const sharePort: SharePort = {
      shareText: () =>
        new Promise((res) => {
          resolveShare = res;
        }),
      copyText: async () => true,
    };

    const props = baseProps({ sharePort });
    let tree = renderCard(props);

    const shareBtn = findElements(
      tree,
      (el) => el.type === stub.PrimaryButton && el.props['label'] === 'Chia sẻ qua ứng dụng',
    )[0];
    const copyBtn = findElements(
      tree,
      (el) => el.type === stub.SecondaryButton && el.props['label'] === 'Sao chép nội dung',
    )[0];

    const sharePending = (shareBtn!.props['onPress'] as () => Promise<void>)();
    await (copyBtn!.props['onPress'] as () => Promise<void>)();
    tree = renderCard(props);
    expect(collectText(tree)).toContain('Đã sao chép nội dung vào bộ nhớ tạm.');

    resolveShare('shared');
    await sharePending;
    tree = renderCard(props);

    const shareBtnAfter = findElements(
      tree,
      (el) => el.type === stub.PrimaryButton && el.props['label'] === 'Chia sẻ qua ứng dụng',
    )[0];
    expect(shareBtnAfter?.props['disabled']).toBe(false);
  });

  it('uses an isolated query key and renders distinct loading and retryable error states for links', () => {
    queryHarness.linksData = undefined;
    queryHarness.isPending = true;
    const loadingTree = renderCard(baseProps({ readers: [], orgMembers: [] }));
    expect(queryHarness.registered[0]?.queryKey[1]).toBe('smart-share-links');
    const loadingText = collectText(loadingTree);
    expect(loadingText).toContain('Đang tải gợi ý khách hàng và dự án liên kết...');
    expect(loadingText).not.toContain('Chưa có khách hàng, dự án hoặc thành viên');

    resetHooks();
    queryHarness.isPending = false;
    queryHarness.isError = true;
    const errorTree = renderCard(baseProps({ readers: [], orgMembers: [], locale: 'en' }));
    const errorText = collectText(errorTree);
    expect(errorText).toContain('Could not load linked contacts and projects.');
    const retryBtn = findElements(
      errorTree,
      (el) => el.type === stub.SecondaryButton && el.props['label'] === 'Retry links',
    )[0];
    expect(retryBtn).toBeDefined();
    (retryBtn!.props['onPress'] as () => void)();
    expect(queryHarness.refetchCalls).toBe(1);
  });

  it('mirrors MeetingLinksCard link mutations, fresh snapshots, and cache removals onto smart-share-links', () => {
    renderCard(baseProps());
    expect(queryHarness.cacheListeners.size).toBe(1);
    const linksKey = ['meetings', 'links', 'https://api.example.test', 'org-alpha', USER_AN, MEETING_ID];

    for (const listener of queryHarness.cacheListeners) {
      listener({
        type: 'updated',
        action: { type: 'invalidate' },
        query: { queryKey: linksKey, state: {} },
      });
    }
    expect(queryHarness.invalidatedKeys.some((k) => k[1] === 'smart-share-links' && k[5] === MEETING_ID)).toBe(true);

    const updatedLinks: ResolvedMeetingLink[] = [
      {
        id: 'link-2',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_ID,
        displayName: 'Công ty Mới',
        createdBy: USER_AN,
        createdAt: '2026-12-24T09:00:00.000Z',
      },
    ];
    for (const listener of queryHarness.cacheListeners) {
      listener({
        type: 'updated',
        action: { type: 'success' },
        query: { queryKey: linksKey, state: { data: { links: updatedLinks } } },
      });
    }
    expect(queryHarness.setDataCalls.some((c) => c.key[1] === 'smart-share-links' && c.data === updatedLinks)).toBe(true);

    for (const listener of queryHarness.cacheListeners) {
      listener({
        type: 'removed',
        query: { queryKey: linksKey, state: {} },
      });
    }
    expect(queryHarness.removedKeys.some((k) => k[1] === 'smart-share-links' && k[5] === MEETING_ID)).toBe(true);
  });

  it('resolves all unlabeled deal and project links concurrently via Promise.allSettled', async () => {
    const deal1 = '55555555-5555-4555-8555-555555555551';
    const deal2 = '55555555-5555-4555-8555-555555555552';
    const proj1 = '66666666-6666-4666-8666-666666666661';
    const proj2 = '66666666-6666-4666-8666-666666666662';
    queryHarness.rawLinksResponse = [
      { id: 'l-d1', meetingId: MEETING_ID, kind: 'deal', targetId: deal1, label: null, createdBy: USER_AN, createdAt: '2026-12-24T08:00:00.000Z' },
      { id: 'l-d2', meetingId: MEETING_ID, kind: 'deal', targetId: deal2, label: '', createdBy: USER_AN, createdAt: '2026-12-24T08:00:00.000Z' },
      { id: 'l-p1', meetingId: MEETING_ID, kind: 'project', targetId: proj1, label: null, createdBy: USER_AN, createdAt: '2026-12-24T08:00:00.000Z' },
      { id: 'l-p2', meetingId: MEETING_ID, kind: 'project', targetId: proj2, label: '', createdBy: USER_AN, createdAt: '2026-12-24T08:00:00.000Z' },
    ];
    queryHarness.dealsById = {
      [deal1]: { title: 'Gói A', partyName: 'Minh Anh' },
      [deal2]: { title: 'Gói B' },
    };
    queryHarness.projectsById = {
      [proj1]: { name: 'Dự án 1' },
      [proj2]: { name: 'Dự án 2' },
    };

    renderCard(baseProps());
    const q = queryHarness.registered[0];
    expect(q).toBeDefined();
    const resolved = (await q!.queryFn({ signal: new AbortController().signal })) as ResolvedMeetingLink[];
    expect(resolved.map((r) => r.displayName)).toEqual([
      'Gói A (Minh Anh)',
      'Gói B',
      'Dự án 1',
      'Dự án 2',
    ]);
  });
});
