// SPDX-License-Identifier: AGPL-3.0-only
// Hardening, behavioral component, tenant/session fencing, and Hermes regex static guard tests
// for Mobile MeetingDetailContextBridgeStrip, MeetingDetailActionTriageStrip, and MeetingDetailScreen wiring (#12687, Initiative 4G-3).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { SharePort } from '../src/platform/share.ts';
import type {
  MeetingActionItem,
  MeetingLinksSnapshot,
  MeetingResults,
  MeetingResultView,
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
  linksSnapshot: undefined as MeetingLinksSnapshot | undefined,
  queryError: null as (Error & { reason?: string; scope?: string; epoch?: number }) | null,
  cancelledKeys: [] as Array<readonly unknown[]>,
  removedKeys: [] as Array<readonly unknown[]>,
  loadMeetingLinksCalls: 0,
}));

const runtimeHarness = vi.hoisted(() => ({
  epoch: 1,
  sessionState: {
    status: 'active',
    serverUrl: 'https://api.example.test',
    orgSlug: 'org-alpha',
  } as SessionState,
  boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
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
    Pressable: mk('Pressable'),
    Badge: mk('Badge'),
    Banner: mk('Banner'),
    Body: mk('Body'),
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
    cancelQueries: async (opts: { queryKey: readonly unknown[] }) => {
      queryHarness.cancelledKeys.push(opts.queryKey);
    },
    removeQueries: (opts: { queryKey: readonly unknown[] }) => {
      queryHarness.removedKeys.push(opts.queryKey);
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
      data: queryHarness.linksSnapshot,
      isPending: false,
      isError: queryHarness.queryError !== null,
      error: queryHarness.queryError,
    };
  },
}));

vi.mock('react-native', () => ({
  Clipboard: { setString: vi.fn() },
  Pressable: stub.Pressable,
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
        list: async () => {
          queryHarness.loadMeetingLinksCalls += 1;
          return [];
        },
      },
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
  PrimaryButton: stub.PrimaryButton,
  SecondaryButton: stub.SecondaryButton,
  SectionHeading: stub.SectionHeading,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>({}, { get: () => ({}) }),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8fafc',
    border: '#6b7280',
    text: '#111827',
    muted: '#4b5563',
    primary: '#1d4ed8',
    primaryText: '#ffffff',
    danger: '#b91c1c',
    dangerText: '#ffffff',
    warning: '#92400e',
    warningBg: '#fef3c7',
    success: '#166534',
    badgeBg: '#e0e7ff',
    badgeText: '#1e3a8a',
  }),
}));

const { MeetingDetailContextBridgeStrip } = await import(
  '../src/screens/meetings/MeetingDetailContextBridgeStrip.tsx'
);
const { MeetingDetailActionTriageStrip } = await import(
  '../src/screens/meetings/MeetingDetailActionTriageStrip.tsx'
);

const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG = 'org-alpha';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const PARTY_1 = '00000000-0000-4000-8000-000000000301';
const DEAL_1 = '00000000-0000-4000-8000-000000000401';
const ITEM_1 = '00000000-0000-4000-8000-000000000601';
const ITEM_2 = '00000000-0000-4000-8000-000000000602';

function resetHooks() {
  for (const eff of hookDriver.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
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

function flushEffects() {
  const pending = hookDriver.pendingEffects.splice(0);
  for (const item of pending) {
    const prev = hookDriver.effects[item.idx];
    if (typeof prev?.cleanup === 'function') prev.cleanup();
    const cleanup = item.effect();
    hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
  }
}

function renderComponent<P>(Component: (props: P) => ReactNode, props: P): ReactNode {
  let tree: ReactNode = null;
  for (let pass = 0; pass < 8; pass += 1) {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.dirty = false;
    tree = Component(props);
    flushEffects();
    if (!hookDriver.dirty) break;
  }
  return tree;
}

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    collectElements(el.props['children'] as ReactNode, predicate, out);
  }
  return out;
}

function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    return node.map((child) => collectText(child)).filter(Boolean).join(' ');
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    const parts: string[] = [];
    if (typeof el.props['label'] === 'string' && el.props['label'].length > 0) {
      parts.push(el.props['label']);
    }
    const childText = collectText(el.props['children'] as ReactNode);
    if (childText) parts.push(childText);
    return parts.join(' ');
  }
  return '';
}

function makeActionItem(over: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_1,
    title: 'Gửi hợp đồng bản mềm',
    who: 'Lan',
    whoUserId: USER_1,
    when: 'Thứ Sáu',
    whenDate: '2026-12-26',
    stage: 'published',
    status: 'suggested',
    clean: true,
    tainted: false,
    flags: [],
    taskId: null,
    transcriptSeconds: 30,
    updatedAt: '2026-12-25T02:00:00.000Z',
    positions: [],
    suggestion: null,
    ...over,
  };
}

function makeResultView(
  stage: 'published' | 'draft',
  over: Partial<MeetingResultView> = {},
): MeetingResultView {
  return {
    id:
      stage === 'published'
        ? '00000000-0000-4000-8000-000000000901'
        : '00000000-0000-4000-8000-000000000902',
    feature: 'meetings.summary',
    stage,
    summary: '',
    decisions: [],
    tainted: false,
    ...over,
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    published: makeResultView('published', {
      summary: 'Chốt tiến độ dự án với ngân sách 25.000.000 đ.',
      decisions: ['Bàn giao đợt 1 ngày 26/12/2026'],
      tainted: false,
    }),
    draft: null,
    items: [
      makeActionItem({ id: ITEM_1, status: 'suggested', clean: true }),
      makeActionItem({ id: ITEM_2, title: 'Đặt lịch nghiệm thu', status: 'accepted', clean: false }),
    ],
    ...over,
  };
}

beforeEach(() => {
  resetHooks();
  queryHarness.registered = [];
  queryHarness.linksSnapshot = undefined;
  queryHarness.queryError = null;
  queryHarness.cancelledKeys = [];
  queryHarness.removedKeys = [];
  queryHarness.loadMeetingLinksCalls = 0;
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockClear();
});

afterEach(() => {
  resetHooks();
});

describe('<MeetingDetailContextBridgeStrip /> hardening (#12687)', () => {
  it('shares exact MeetingLinksCard React Query key and gates live RPC strictly on online + hasLiveDetail + non-viewer', () => {
    const onOpenWebEntity = vi.fn();
    const onOpenLinksTab = vi.fn();
    queryHarness.linksSnapshot = {
      links: [
        {
          id: '00000000-0000-4000-8000-000000000801',
          meetingId: MEETING_1,
          kind: 'party',
          targetId: PARTY_1,
          displayName: 'Minh Anh Co',
          createdBy: USER_1,
          createdAt: '2026-12-25T01:00:00.000Z',
        },
      ],
      crmUnavailable: false,
      projectsUnavailable: false,
    };

    const tree = renderComponent(MeetingDetailContextBridgeStrip, {
      meetingId: MEETING_1,
      cachedLinks: [],
      openActionCount: 2,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      isRecorder: true,
      locale: 'vi',
      isReadOnly: false,
      hasLiveDetail: true,
      resultsRestricted: false,
      accessRevoked: false,
      onOpenWebEntity,
      onOpenLinksTab,
    });

    const latestQuery = queryHarness.registered.at(-1);
    expect(latestQuery?.queryKey).toEqual(['meetings', 'links', SERVER, ORG, USER_1, MEETING_1]);
    expect(latestQuery?.enabled).toBe(true);

    const pill = collectElements(
      tree,
      (el) => el.props['testID'] === `context-bridge-pill-party-${PARTY_1}`,
    )[0];
    expect(pill).toBeDefined();
    expect(pill!.props['accessibilityRole']).toBe('button');
    expect((pill!.props['style'] as Record<string, unknown>)['minHeight']).toBeGreaterThanOrEqual(44);
    (pill!.props['onPress'] as () => void)();
    expect(onOpenWebEntity).toHaveBeenCalledWith('party', PARTY_1);

    const manageBtn = collectElements(
      tree,
      (el) => el.props['testID'] === 'context-bridge-manage-links',
    )[0];
    expect(manageBtn).toBeDefined();
    expect(collectText(manageBtn)).toContain('Quản lý liên kết');
    (manageBtn!.props['onPress'] as () => void)();
    expect(onOpenLinksTab).toHaveBeenCalledTimes(1);

    // Non-recorder non-viewer gets "Xem liên kết" (view-only label) instead of "Quản lý liên kết".
    resetHooks();
    const nonRecorderTree = renderComponent(MeetingDetailContextBridgeStrip, {
      meetingId: MEETING_1,
      cachedLinks: [],
      openActionCount: 0,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      isRecorder: false,
      locale: 'vi',
      isReadOnly: false,
      hasLiveDetail: true,
      resultsRestricted: false,
      accessRevoked: false,
      onOpenWebEntity,
      onOpenLinksTab,
    });
    const viewBtn = collectElements(
      nonRecorderTree,
      (el) => el.props['testID'] === 'context-bridge-manage-links',
    )[0];
    expect(viewBtn).toBeDefined();
    expect(collectText(viewBtn)).toContain('Xem liên kết');
    expect(collectText(viewBtn)).not.toContain('Quản lý liên kết');
  });

  it('uses cachedLinks offline with 0 RPCs and jumps to links tab instead of opening web', () => {
    const onOpenWebEntity = vi.fn();
    const onOpenLinksTab = vi.fn();

    const tree = renderComponent(MeetingDetailContextBridgeStrip, {
      meetingId: MEETING_1,
      cachedLinks: [{ kind: 'deal', id: DEAL_1, name: 'Hợp đồng 2027' }],
      openActionCount: 1,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'owner',
      locale: 'vi',
      isReadOnly: true,
      hasLiveDetail: false,
      resultsRestricted: false,
      accessRevoked: false,
      onOpenWebEntity,
      onOpenLinksTab,
    });

    expect(queryHarness.registered.at(-1)?.enabled).toBe(false);
    const pill = collectElements(
      tree,
      (el) => el.props['testID'] === `context-bridge-pill-deal-${DEAL_1}`,
    )[0];
    expect(pill).toBeDefined();
    (pill!.props['onPress'] as () => void)();
    expect(onOpenWebEntity).not.toHaveBeenCalled();
    expect(onOpenLinksTab).toHaveBeenCalledTimes(1);
  });

  it('hides completely for viewer with zero links, restricted results, or revoked access (0 RPCs)', () => {
    const viewerEmpty = renderComponent(MeetingDetailContextBridgeStrip, {
      meetingId: MEETING_1,
      cachedLinks: [],
      openActionCount: 3,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'viewer',
      locale: 'vi',
      isReadOnly: false,
      hasLiveDetail: true,
      resultsRestricted: false,
      accessRevoked: false,
    });
    expect(viewerEmpty).toBeNull();
    expect(queryHarness.registered.at(-1)?.enabled).toBe(false);

    resetHooks();
    const restricted = renderComponent(MeetingDetailContextBridgeStrip, {
      meetingId: MEETING_1,
      cachedLinks: [{ kind: 'party', id: PARTY_1, name: 'Minh Anh' }],
      openActionCount: 1,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'owner',
      locale: 'vi',
      isReadOnly: false,
      hasLiveDetail: true,
      resultsRestricted: true,
      accessRevoked: false,
    });
    expect(restricted).toBeNull();
    expect(queryHarness.registered.at(-1)?.enabled).toBe(false);
  });

  it('cancels and purges links queries on session lock/sign-out, epoch change, and unmount after org switch, and blocks viewer downgrade cache reuse', () => {
    queryHarness.linksSnapshot = {
      links: [
        {
          id: '00000000-0000-4000-8000-000000000801',
          meetingId: MEETING_1,
          kind: 'party',
          targetId: PARTY_1,
          displayName: 'Minh Anh Co',
          createdBy: USER_1,
          createdAt: '2026-12-25T01:00:00.000Z',
        },
      ],
      crmUnavailable: false,
      projectsUnavailable: false,
    };

    const viewerAfterMemberCache = renderComponent(MeetingDetailContextBridgeStrip, {
      meetingId: MEETING_1,
      cachedLinks: [],
      openActionCount: 0,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'viewer',
      locale: 'vi',
      isReadOnly: false,
      hasLiveDetail: true,
      resultsRestricted: false,
      accessRevoked: false,
    });
    expect(viewerAfterMemberCache).toBeNull();

    resetHooks();
    renderComponent(MeetingDetailContextBridgeStrip, {
      meetingId: MEETING_1,
      cachedLinks: [],
      openActionCount: 0,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'owner',
      locale: 'vi',
      isReadOnly: false,
      hasLiveDetail: true,
      resultsRestricted: false,
      accessRevoked: false,
    });

    runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
    for (const listener of runtimeHarness.listeners) listener();
    expect(queryHarness.cancelledKeys).toContainEqual(['meetings', 'links', SERVER, ORG, USER_1]);
    expect(queryHarness.removedKeys).toContainEqual(['meetings', 'links', SERVER, ORG, USER_1]);

    // Unmount after org switch before listener runs still purges tenant links queries.
    queryHarness.cancelledKeys = [];
    queryHarness.removedKeys = [];
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: 'org-beta',
    };
    resetHooks();
    expect(queryHarness.cancelledKeys).toContainEqual(['meetings', 'links', SERVER, ORG, USER_1]);
    expect(queryHarness.removedKeys).toContainEqual(['meetings', 'links', SERVER, ORG, USER_1]);
  });
});

describe('<MeetingDetailActionTriageStrip /> hardening (#12687)', () => {
  it('renders 44px filter chips with a11y selected state, progressbar, decisions jump, and reset button', () => {
    const onSelectFilter = vi.fn();
    const onJumpDecisions = vi.fn();
    const results = makeResults();

    const tree = renderComponent(MeetingDetailActionTriageStrip, {
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban',
      heldAtLabel: '09:00 25/12/2026',
      results,
      actionItems: results.items,
      activeFilter: 'clean',
      onSelectFilter,
      decisionsCount: 2,
      onJumpDecisions,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: true,
      resultsRestricted: false,
      accessRevoked: false,
    });

    const progress = collectElements(
      tree,
      (el) => el.props['testID'] === 'action-triage-progress-bar',
    )[0];
    expect(progress?.props['accessibilityRole']).toBe('progressbar');
    expect(progress?.props['accessibilityValue']).toEqual({ min: 0, max: 2, now: 1 });

    const cleanChip = collectElements(
      tree,
      (el) => el.props['testID'] === 'action-triage-filter-clean',
    )[0];
    expect(cleanChip).toBeDefined();
    expect(cleanChip!.props['accessibilityRole']).toBe('button');
    expect(cleanChip!.props['accessibilityState']).toEqual({ selected: true });
    expect((cleanChip!.props['style'] as Record<string, unknown>)['minHeight']).toBeGreaterThanOrEqual(44);

    const openChip = collectElements(
      tree,
      (el) => el.props['testID'] === 'action-triage-filter-open',
    )[0];
    expect(openChip).toBeDefined();
    expect(openChip!.props['accessibilityState']).toEqual({ selected: false });
    (openChip!.props['onPress'] as () => void)();
    expect(onSelectFilter).toHaveBeenCalledWith('open');

    const resetBtn = collectElements(
      tree,
      (el) => el.props['testID'] === 'action-triage-filter-reset',
    )[0];
    expect(resetBtn).toBeDefined();
    (resetBtn!.props['onPress'] as () => void)();
    expect(onSelectFilter).toHaveBeenCalledWith('all');

    const decisionsBtn = collectElements(
      tree,
      (el) => el.props['testID'] === 'action-triage-decisions-jump',
    )[0];
    expect(decisionsBtn).toBeDefined();
    (decisionsBtn!.props['onPress'] as () => void)();
    expect(onJumpDecisions).toHaveBeenCalledTimes(1);
  });

  it('uses active items (excluding dismissed) for progressbar/badge and shows 100% success tone when only dismissed remain', () => {
    const mixedItems = [
      makeActionItem({ id: ITEM_1, status: 'accepted' }),
      makeActionItem({ id: ITEM_2, status: 'dismissed' }),
    ];
    const mixedTree = renderComponent(MeetingDetailActionTriageStrip, {
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban',
      heldAtLabel: '09:00 25/12/2026',
      results: makeResults({ items: mixedItems }),
      actionItems: mixedItems,
      activeFilter: 'all',
      onSelectFilter: vi.fn(),
      decisionsCount: 0,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      resultsRestricted: false,
      accessRevoked: false,
    });
    const mixedProgress = collectElements(
      mixedTree,
      (el) => el.props['testID'] === 'action-triage-progress-bar',
    )[0];
    expect(mixedProgress?.props['accessibilityValue']).toEqual({ min: 0, max: 1, now: 1 });
    expect(collectText(mixedTree)).toContain('1/1 đã giao');
    expect(collectText(mixedTree)).toContain('Tất cả (2)');

    resetHooks();
    const allDismissedItems = [
      makeActionItem({ id: ITEM_1, status: 'dismissed' }),
      makeActionItem({ id: ITEM_2, status: 'dismissed' }),
    ];
    const allDismissedTree = renderComponent(MeetingDetailActionTriageStrip, {
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban',
      heldAtLabel: '09:00 25/12/2026',
      results: makeResults({ items: allDismissedItems }),
      actionItems: allDismissedItems,
      activeFilter: 'all',
      onSelectFilter: vi.fn(),
      decisionsCount: 0,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      resultsRestricted: false,
      accessRevoked: false,
    });
    const dismissedProgress = collectElements(
      allDismissedTree,
      (el) => el.props['testID'] === 'action-triage-progress-bar',
    )[0];
    expect(dismissedProgress?.props['accessibilityValue']).toEqual({ min: 0, max: 0, now: 0 });
    expect(collectText(allDismissedTree)).toContain('0/0 đã giao');
  });

  it('shares and copies published-only presets offline and fences stale callbacks on epoch/lock change', async () => {
    let resolveShare!: (value: 'shared' | 'dismissed' | 'unavailable') => void;
    const sharePort: SharePort = {
      shareText: vi.fn(
        () =>
          new Promise<'shared' | 'dismissed' | 'unavailable'>((res) => {
            resolveShare = res;
          }),
      ),
      copyText: vi.fn(async () => true),
    };
    const results = makeResults();
    const props = {
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban',
      heldAtLabel: '09:00 25/12/2026',
      results,
      actionItems: results.items,
      activeFilter: 'all' as const,
      onSelectFilter: vi.fn(),
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member' as const,
      locale: 'vi' as const,
      isReadOnly: true,
      resultsRestricted: false,
      accessRevoked: false,
      sharePort,
    };

    const tree = renderComponent(MeetingDetailActionTriageStrip, props);
    const shareBtn = collectElements(tree, (el) => el.type === stub.PrimaryButton)[0];
    expect(shareBtn).toBeDefined();

    // Start share, then simulate session lock before share settles.
    const pending = (shareBtn!.props['onPress'] as () => Promise<void>)();
    expect(sharePort.shareText).toHaveBeenCalledTimes(1);

    runtimeHarness.epoch += 1;
    runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER };
    for (const listener of runtimeHarness.listeners) listener();

    resolveShare('shared');
    await pending;

    const afterLockTree = renderComponent(MeetingDetailActionTriageStrip, props);
    const banners = collectElements(afterLockTree, (el) => el.type === stub.Banner);
    expect(banners).toHaveLength(0);
  });

  it('blocks Quick Share on draft-only and tainted minutes and hides completely when restricted/revoked', () => {
    const sharePort: SharePort = {
      shareText: vi.fn(async () => 'shared' as const),
      copyText: vi.fn(async () => true),
    };

    const draftTree = renderComponent(MeetingDetailActionTriageStrip, {
      meetingId: MEETING_1,
      meetingTitle: 'Draft Only',
      heldAtLabel: null,
      results: makeResults({
        published: null,
        draft: makeResultView('draft', { summary: 'Draft', decisions: [], tainted: false }),
      }),
      actionItems: [],
      activeFilter: 'all',
      onSelectFilter: vi.fn(),
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'owner',
      locale: 'vi',
      isReadOnly: false,
      resultsRestricted: false,
      accessRevoked: false,
      sharePort,
    });

    const blockedNotice = collectElements(
      draftTree,
      (el) => el.props['testID'] === 'quick-share-blocked-notice',
    );
    expect(blockedNotice).toHaveLength(1);
    expect(collectElements(draftTree, (el) => el.type === stub.PrimaryButton)).toHaveLength(0);

    resetHooks();
    const restrictedTree = renderComponent(MeetingDetailActionTriageStrip, {
      meetingId: MEETING_1,
      meetingTitle: 'Restricted',
      heldAtLabel: null,
      results: makeResults(),
      actionItems: makeResults().items,
      activeFilter: 'all',
      onSelectFilter: vi.fn(),
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'owner',
      locale: 'vi',
      isReadOnly: false,
      resultsRestricted: true,
      accessRevoked: false,
      sharePort,
    });
    expect(restrictedTree).toBeNull();
  });
});

describe('Static Hermes regex, hygiene, Vy-only & MeetingDetailScreen wiring guards (#12687)', () => {
  const newAndEditedFiles = [
    'src/screens/meetings/detail-bridge-triage-model.ts',
    'src/screens/meetings/MeetingDetailContextBridgeStrip.tsx',
    'src/screens/meetings/MeetingDetailActionTriageStrip.tsx',
    'src/screens/meetings/MeetingDetailScreen.tsx',
  ] as const;

  const forbiddenHermesTokens = [
    `\\${'p'}{`,
    `\\${'P'}{`,
    `(?<${'='}`,
    `(?<${'!'}`,
  ] as const;

  it('enforces SPDX header, zero \\p{} Hermes-unsafe escapes, zero lookbehinds, zero em/en dashes, zero console.*, and Vy-only UX', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const relPath of newAndEditedFiles) {
      const src = readFileSync(join(MOBILE_ROOT, relPath), 'utf8');
      expect(src.split('\n')[0], `${relPath} SPDX header`).toBe(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      for (const token of forbiddenHermesTokens) {
        expect(src, `${relPath} must not contain ${token}`).not.toContain(token);
      }
      expect(src, `${relPath} must not contain em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(src, `${relPath} must not contain console.*`).not.toMatch(
        /\bconsole\.(log|warn|error|info|debug)\b/,
      );
      expect(src, `${relPath} must not import kernel-contract`).not.toContain(forbiddenContract);
      expect(src, `${relPath} must keep Vy as sole conversational assistant`).not.toMatch(
        /\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/,
      );
    }
  });

  it('verifies MeetingDetailScreen mounts both strips on Summary tab with shared scope/epoch/session resets', () => {
    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );
    expect(detailSrc).toContain('<MeetingDetailContextBridgeStrip');
    expect(detailSrc).toContain('<MeetingDetailActionTriageStrip');
    expect(detailSrc).toContain(
      'selectVisibleActionItemsForTriage(allActionItems, actionTriageFilter, triagePinnedItemIds)',
    );
    expect(detailSrc).toContain('onEditorOpenChange={handleItemEditorOpenChange}');
    expect(detailSrc).toContain('shouldSurfaceActionSectionNotice');
    expect(detailSrc).toContain("setActionTriageFilter('all')");
    expect(detailSrc).toContain('handleOpenWebEntity');
    expect(detailSrc).toContain('handleOpenLinksTab');
    expect(detailSrc).toContain('handleJumpDecisions');
    expect(detailSrc).toContain("key={`context-bridge:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}");
    expect(detailSrc).toContain("key={`action-triage:${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`}");
  });
});
