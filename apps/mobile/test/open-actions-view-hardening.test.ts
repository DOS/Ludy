// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for Mobile OpenActionsView (#11654):
// 1. Stale-session query abort tagging (`isStaleSession: true`) and suppression in error banner & count effect.
// 2. Trimmed `isOpenActionsBoundUser` matching and React Query cache purge + count reset on scope/session drop.
// 3. Hermes-safe Unicode display sanitization and finite retry-after / Gregorian date guards.
// 4. Synchronous `loadingMoreRef` + sequence fence on `fetchNextPage` and alert accessibility on banners.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type {
  LoadedOpenActionItems,
  MeetingActionFailureReason,
} from '../src/screens/meetings/actions.ts';
import type { OpenActionItemRow, OpenFocusAnswer } from '../src/screens/meetings/model.ts';
import type { CopyOrShareOutcome } from '../src/screens/meetings/transcript-search.ts';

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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

interface RegisteredInfiniteQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { pageParam: number; signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: boolean;
};

interface MockInfiniteQueryState {
  data: { pages: LoadedOpenActionItems[]; pageParams: number[] } | undefined;
  isPending: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  isError: boolean;
  error: MockQueryError | null;
  refetch: ReturnType<typeof vi.fn>;
  fetchNextPage: ReturnType<typeof vi.fn>;
}

interface AlertButtonSpec {
  text?: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: () => void;
}

interface AlertOptionsSpec {
  cancelable?: boolean;
  onDismiss?: () => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

interface HookStore {
  states: unknown[];
  stateCursor: number;
  refs: Array<{ current: unknown }>;
  refCursor: number;
  memos: MemoRecord[];
  memoCursor: number;
  callbacks: MemoRecord[];
  callbackCursor: number;
  effects: Array<EffectRecord | undefined>;
  effectCursor: number;
  pendingEffects: PendingEffect[];
  dirty: boolean;
}

function createHookStore(): HookStore {
  return {
    states: [],
    stateCursor: 0,
    refs: [],
    refCursor: 0,
    memos: [],
    memoCursor: 0,
    callbacks: [],
    callbackCursor: 0,
    effects: [],
    effectCursor: 0,
    pendingEffects: [],
    dirty: false,
  };
}

const hookContext = vi.hoisted(() => ({
  active: {
    states: [] as unknown[],
    stateCursor: 0,
    refs: [] as Array<{ current: unknown }>,
    refCursor: 0,
    memos: [] as MemoRecord[],
    memoCursor: 0,
    callbacks: [] as MemoRecord[],
    callbackCursor: 0,
    effects: [] as Array<EffectRecord | undefined>,
    effectCursor: 0,
    pendingEffects: [] as PendingEffect[],
    dirty: false,
  },
}));

const runtimeHarness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    epoch: 1,
    sessionState: {
      status: 'active',
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
    } as SessionState,
    boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
    listeners,
    reportKernelError: vi.fn(),
    clearScope: vi.fn(async (_scope: unknown) => undefined),
    clear: vi.fn(async () => undefined),
    markActionItemAccepted: vi.fn(async (_input: unknown) => undefined),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) listener();
    },
  };
});

const queryHarness = vi.hoisted(() => ({
  invalidateQueries: vi.fn(async (_filters: unknown) => undefined),
  removeQueries: vi.fn((_filters?: unknown) => undefined),
  registeredQuery: null as RegisteredInfiniteQuery | null,
  queryState: null as unknown,
}));

const actionsMock = vi.hoisted(() => ({
  loadOpenActionItems: vi.fn(),
  acceptOpenActionItem: vi.fn(),
  dismissMeetingActionItem: vi.fn(),
  pickOpenActionsFocus: vi.fn(),
}));

const shareMock = vi.hoisted(() => ({
  copyOrShareQuoteText: vi.fn(),
}));

const alertMock = vi.hoisted(() =>
  vi.fn(
    (
      _title: string,
      _message?: string,
      _buttons?: AlertButtonSpec[],
      _options?: AlertOptionsSpec,
    ) => undefined,
  ),
);

const stubComponents = vi.hoisted(() => {
  const make = (name: string) => {
    const fn = (props: Record<string, unknown>) => props;
    Object.defineProperty(fn, 'name', { value: name });
    return fn;
  };
  return {
    ActivityIndicator: make('ActivityIndicator'),
    FlatList: make('FlatList'),
    Pressable: make('Pressable'),
    RefreshControl: make('RefreshControl'),
    Text: make('Text'),
    TextInput: make('TextInput'),
    View: make('View'),
    Badge: make('Badge'),
    Banner: make('Banner'),
    Body: make('Body'),
    ChoiceChip: make('ChoiceChip'),
    PrimaryButton: make('PrimaryButton'),
    SecondaryButton: make('SecondaryButton'),
    SectionHeading: make('SectionHeading'),
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      const store = hookContext.active;
      const idx = store.stateCursor++;
      if (idx >= store.states.length) {
        store.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = store.states[idx] as S;
        const next = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
        if (!Object.is(prev, next)) {
          store.states[idx] = next;
          store.dirty = true;
        }
      };
      return [store.states[idx] as S, setState] as const;
    }) as unknown as typeof actual.useState,
    useRef: (<T,>(initialValue?: T) => {
      const store = hookContext.active;
      const idx = store.refCursor++;
      if (idx >= store.refs.length) {
        store.refs.push({ current: initialValue });
      }
      return store.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useMemo: (<T,>(factory: () => T, deps: readonly unknown[] | undefined) => {
      const store = hookContext.active;
      const idx = store.memoCursor++;
      const existing = store.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        store.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    }) as typeof actual.useMemo,
    useCallback: (<T extends (...args: never[]) => unknown>(
      fn: T,
      deps: readonly unknown[] | undefined,
    ) => {
      const store = hookContext.active;
      const idx = store.callbackCursor++;
      const existing = store.callbacks[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        store.callbacks[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
    }) as unknown as typeof actual.useCallback,
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      const store = hookContext.active;
      const idx = store.effectCursor++;
      const existing = store.effects[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        store.pendingEffects.push({ idx, effect, deps });
      }
    }) as typeof actual.useEffect,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => ({
      invalidateQueries: queryHarness.invalidateQueries,
      removeQueries: queryHarness.removeQueries,
    }),
    useInfiniteQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { pageParam: number; signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      queryHarness.registeredQuery = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      return queryHarness.queryState;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Alert: { alert: alertMock },
  FlatList: stubComponents.FlatList,
  Pressable: stubComponents.Pressable,
  RefreshControl: stubComponents.RefreshControl,
  Share: { share: vi.fn(async () => ({ action: 'sharedAction' })) },
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  return {
    clientFor: (serverUrl: string) => ({ serverUrl }),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      clearScope: (scope: unknown) => runtimeHarness.clearScope(scope),
      clear: () => runtimeHarness.clear(),
      markActionItemAccepted: (input: unknown) => runtimeHarness.markActionItemAccepted(input),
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
    t: makeTranslator('vi'),
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubComponents.Badge,
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  ChoiceChip: stubComponents.ChoiceChip,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>({}, { get: () => ({}) }),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8f9fa',
    border: '#d0d7de',
    text: '#111827',
    muted: '#6b7280',
    primary: '#2563eb',
    danger: '#dc2626',
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadOpenActionItems: (...args: unknown[]) => actionsMock.loadOpenActionItems(...args),
  acceptOpenActionItem: (...args: unknown[]) => actionsMock.acceptOpenActionItem(...args),
  dismissMeetingActionItem: (...args: unknown[]) => actionsMock.dismissMeetingActionItem(...args),
  pickOpenActionsFocus: (...args: unknown[]) => actionsMock.pickOpenActionsFocus(...args),
}));

vi.mock('../src/screens/meetings/transcript-search.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/transcript-search.ts')>();
  return {
    ...actual,
    copyOrShareQuoteText: (...args: Parameters<typeof actual.copyOrShareQuoteText>) =>
      shareMock.copyOrShareQuoteText(...args),
  };
});

const {
  OpenActionsView,
  clampOpenActionsCount,
  clampOpenActionsRetryAfterSeconds,
  formatOpenActionsDate,
  isOpenActionsBoundUser,
  isStaleOpenActionsSessionError,
} = await import('../src/screens/meetings/OpenActionsView.tsx');

type ViewProps = Parameters<typeof OpenActionsView>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const SEAT_1 = '00000000-0000-4000-8000-000000000501';
const SEAT_2 = '00000000-0000-4000-8000-000000000502';

function makeRow(overrides: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: ITEM_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban đầu tuần',
    heldAt: '2026-12-18T02:00:00.000Z',
    title: 'Gửi báo giá cho khách hàng Minh',
    who: 'Lan',
    whoUserId: USER_1,
    when: 'Thứ 6',
    whenDate: '2026-12-20',
    overdue: true,
    assigned: false,
    assigneeSeat: null,
    taskStatus: null,
    taskHidden: false,
    clean: true,
    isRecorder: true,
    updatedAt: '2026-12-18T03:00:00.000Z',
    flags: [],
    positions: [{ id: SEAT_1, title: 'Kinh doanh' }],
    links: [],
    ...overrides,
  };
}

function makeLoadedPage(
  rows: OpenActionItemRow[] = [makeRow()],
  extra: Partial<LoadedOpenActionItems['result']> = {},
): LoadedOpenActionItems {
  return {
    result: {
      rows,
      totalOpen: rows.length,
      overdueCount: rows.filter((r) => r.overdue).length,
      hasMore: false,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
      ...extra,
    },
    chartPositions: [
      {
        id: SEAT_1,
        title: 'Kinh doanh',
        module: 'crm',
        roleKey: 'sales',
        status: 'active',
        reportsTo: null,
        holder: null,
        jobDescription: {},
        leScope: ['*'],
      },
      {
        id: SEAT_2,
        title: 'Kế toán',
        module: 'finance',
        roleKey: 'accounting',
        status: 'active',
        reportsTo: null,
        holder: null,
        jobDescription: {},
        leScope: ['*'],
      },
    ],
  };
}

function makeFocusAnswer(overrides: Partial<OpenFocusAnswer> = {}): OpenFocusAnswer {
  return {
    by: 'vy',
    why: null,
    rows: 1,
    offered: 1,
    dropped: 0,
    more: false,
    picks: [
      {
        id: ITEM_1,
        meetingId: MEETING_1,
        meetingTitle: 'Họp giao ban đầu tuần',
        heldAt: '2026-12-18T02:00:00.000Z',
        title: 'Gửi báo giá cho khách hàng Minh',
        whenDate: '2026-12-20',
        overdue: true,
        assigned: false,
        reason: 'Quá hạn và ảnh hưởng trực tiếp đơn hàng tuần này.',
      },
    ],
    ...overrides,
  };
}

function makeInfiniteQueryState(
  overrides: Partial<MockInfiniteQueryState> = {},
): MockInfiniteQueryState {
  return {
    data: { pages: [makeLoadedPage()], pageParams: [0] },
    isPending: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ isSuccess: true })),
    fetchNextPage: vi.fn(async () => ({ isSuccess: true })),
    ...overrides,
  };
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...overrides,
  };
}

function makeProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    locale: 'vi',
    isReadOnly: false,
    isActiveTab: true,
    sharePort: makeSharePort(),
    headerContent: null,
    onOpenMeeting: vi.fn(),
    onAllCountChange: vi.fn(),
    onScopeRevoked: vi.fn(),
    ...overrides,
  };
}

function findElementsByType(
  node: ReactNode,
  component: unknown,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    if (cur.type === component) out.push(cur as ReactElement<Record<string, unknown>>);
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
    if ('ListHeaderComponent' in props) visit(props['ListHeaderComponent'] as ReactNode);
    if ('ListEmptyComponent' in props) visit(props['ListEmptyComponent'] as ReactNode);
    if ('ListFooterComponent' in props) visit(props['ListFooterComponent'] as ReactNode);
    if ('refreshControl' in props) visit(props['refreshControl'] as ReactNode);
  };
  visit(node);
  return out;
}

function findButtons(node: ReactNode, component: unknown, label: string) {
  return findElementsByType(node, component).filter((el) => el.props['label'] === label);
}

function collectStrings(node: ReactNode): string[] {
  const out: string[] = [];
  const visit = (cur: ReactNode) => {
    if (typeof cur === 'string') {
      out.push(cur);
      return;
    }
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    const props = cur.props as Record<string, unknown>;
    if (typeof cur.type === 'function' && cur.type.name === 'OpenFocusPanel') {
      visit((cur.type as (p: Record<string, unknown>) => ReactNode)(props));
      return;
    }
    if (typeof props['label'] === 'string') out.push(props['label']);
    if ('children' in props) visit(props['children'] as ReactNode);
    if ('ListHeaderComponent' in props) visit(props['ListHeaderComponent'] as ReactNode);
    if ('ListEmptyComponent' in props) visit(props['ListEmptyComponent'] as ReactNode);
    if ('ListFooterComponent' in props) visit(props['ListFooterComponent'] as ReactNode);
  };
  visit(node);
  return out;
}

function press(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') throw new Error('Expected an onPress function');
  (onPress as () => void)();
}

function getFlatListProps(tree: ReactNode): {
  data: Array<Record<string, unknown>>;
  renderItem: (info: { item: Record<string, unknown> }) => ReactElement<Record<string, unknown>>;
} {
  const flatLists = findElementsByType(tree, stubComponents.FlatList);
  expect(flatLists.length).toBe(1);
  return flatLists[0]!.props as {
    data: Array<Record<string, unknown>>;
    renderItem: (info: { item: Record<string, unknown> }) => ReactElement<Record<string, unknown>>;
  };
}

function renderFunctionElement(el: ReactElement<Record<string, unknown>>): ReactNode {
  const prevStore = hookContext.active;
  const localStore = createHookStore();
  hookContext.active = localStore;
  try {
    const fn = el.type as (props: Record<string, unknown>) => ReactNode;
    const rendered = fn(el.props);
    for (const item of localStore.pendingEffects.splice(0)) {
      localStore.effects[item.idx] = { deps: item.deps, cleanup: item.effect() };
    }
    return rendered;
  } finally {
    hookContext.active = prevStore;
  }
}

function createDriver() {
  const store = createHookStore();
  let latestProps: ViewProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: ViewProps): ReactNode {
    latestProps = props;
    hookContext.active = store;
    store.stateCursor = 0;
    store.refCursor = 0;
    store.memoCursor = 0;
    store.callbackCursor = 0;
    store.effectCursor = 0;
    store.pendingEffects = [];
    store.dirty = false;
    const tree = OpenActionsView(props);
    latestTree = tree;
    for (const item of store.pendingEffects.splice(0)) {
      const prev = store.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      store.effects[item.idx] = { deps: item.deps, cleanup: item.effect() };
    }
    return tree;
  }

  function render(props: ViewProps): ReactNode {
    let tree = renderOnce(props);
    for (let i = 0; i < 8 && store.dirty; i += 1) {
      tree = renderOnce(props);
    }
    return tree;
  }

  function flush(): ReactNode {
    if (!latestProps) throw new Error('Render before flush');
    return render(latestProps);
  }

  function unmount(): void {
    hookContext.active = store;
    for (const rec of store.effects) {
      if (rec && typeof rec.cleanup === 'function') rec.cleanup();
    }
    store.effects = [];
  }

  return {
    render,
    flush,
    unmount,
    tree: () => latestTree,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function resetHarness() {
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.clearScope.mockReset().mockResolvedValue(undefined);
  runtimeHarness.clear.mockReset().mockResolvedValue(undefined);
  runtimeHarness.markActionItemAccepted.mockReset().mockResolvedValue(undefined);

  queryHarness.invalidateQueries.mockReset().mockResolvedValue(undefined);
  queryHarness.removeQueries.mockReset();
  queryHarness.registeredQuery = null;
  queryHarness.queryState = makeInfiniteQueryState();

  actionsMock.loadOpenActionItems.mockReset();
  actionsMock.acceptOpenActionItem.mockReset();
  actionsMock.dismissMeetingActionItem.mockReset();
  actionsMock.pickOpenActionsFocus.mockReset();

  shareMock.copyOrShareQuoteText.mockReset().mockResolvedValue('copied' satisfies CopyOrShareOutcome);
  alertMock.mockReset();
}

describe('OpenActionsView hardening pure helpers (#11654)', () => {
  it('identifies internal stale-session query errors and rejects real backend failures', () => {
    expect(
      isStaleOpenActionsSessionError(
        Object.assign(new Error('stale-session'), { isStaleSession: true as const }),
      ),
    ).toBe(true);
    expect(isStaleOpenActionsSessionError(new Error('stale-session'))).toBe(true);
    expect(isStaleOpenActionsSessionError({ isStaleSession: true })).toBe(true);
    expect(
      isStaleOpenActionsSessionError(Object.assign(new Error('network'), { reason: 'network' })),
    ).toBe(false);
    expect(
      isStaleOpenActionsSessionError(
        Object.assign(new Error('stale-session'), { reason: 'auth' }),
      ),
    ).toBe(false);
    expect(isStaleOpenActionsSessionError(new Error('generic'))).toBe(false);
    expect(isStaleOpenActionsSessionError(null)).toBe(false);
    expect(isStaleOpenActionsSessionError(undefined)).toBe(false);
    expect(isStaleOpenActionsSessionError('stale-session')).toBe(false);
  });

  it('compares trimmed non-empty user IDs in isOpenActionsBoundUser and fails closed on blanks', () => {
    expect(isOpenActionsBoundUser(USER_1, USER_1)).toBe(true);
    expect(isOpenActionsBoundUser(`  ${USER_1}  `, USER_1)).toBe(true);
    expect(isOpenActionsBoundUser(USER_1, `\t${USER_1}\n`)).toBe(true);
    expect(isOpenActionsBoundUser(` ${USER_1} `, ` ${USER_1} `)).toBe(true);
    expect(isOpenActionsBoundUser(` ${USER_1} `, ` ${USER_2} `)).toBe(false);
    expect(isOpenActionsBoundUser('   ', '   ')).toBe(false);
    expect(isOpenActionsBoundUser('', '')).toBe(false);
    expect(isOpenActionsBoundUser(null, USER_1)).toBe(false);
    expect(isOpenActionsBoundUser(USER_1, null)).toBe(false);
    expect(isOpenActionsBoundUser(undefined, USER_1)).toBe(false);
  });

  it('clamps retryAfterSeconds and counts against non-finite, zero, negative, or extreme values', () => {
    expect(clampOpenActionsRetryAfterSeconds(15)).toBe(15);
    expect(clampOpenActionsRetryAfterSeconds(0.2)).toBe(1);
    expect(clampOpenActionsRetryAfterSeconds(12.4)).toBe(13);
    expect(clampOpenActionsRetryAfterSeconds(999_999)).toBe(86_400);
    expect(clampOpenActionsRetryAfterSeconds(0)).toBeNull();
    expect(clampOpenActionsRetryAfterSeconds(-5)).toBeNull();
    expect(clampOpenActionsRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(clampOpenActionsRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampOpenActionsRetryAfterSeconds(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(clampOpenActionsRetryAfterSeconds(null)).toBeNull();
    expect(clampOpenActionsRetryAfterSeconds(undefined)).toBeNull();
    expect(clampOpenActionsRetryAfterSeconds('30')).toBeNull();

    expect(clampOpenActionsCount(5)).toBe(5);
    expect(clampOpenActionsCount(5.9)).toBe(5);
    expect(clampOpenActionsCount(0)).toBe(0);
    expect(clampOpenActionsCount(-3)).toBe(0);
    expect(clampOpenActionsCount(Number.NaN)).toBe(0);
    expect(clampOpenActionsCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampOpenActionsCount(null)).toBe(0);
  });

  it('validates Gregorian calendar dates strictly in formatOpenActionsDate', () => {
    expect(formatOpenActionsDate('2026-12-20', 'vi')).toBe('20/12/2026');
    expect(formatOpenActionsDate('2026-12-20', 'en')).toBe('2026-12-20');
    expect(formatOpenActionsDate('2024-02-29', 'vi')).toBe('29/02/2024');
    expect(formatOpenActionsDate('2026-12-18T02:00:00.000Z', 'en')).toMatch(/^2026-12-1[78]$/);

    const invalidInputs: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      12345,
      'not-a-date',
      '2026-02-29',
      '2026-02-31',
      '2026-13-01',
      '2026-02-31T08:00:00.000Z',
      '2026-12-18T25:00:00.000Z',
      '2026-12-18T08:61:00.000Z',
      '2026-12-18T08:00:00+25:00',
      '0050-01-01',
      '1969-12-31',
      '\u202E2026-02-31',
    ];
    for (const bad of invalidInputs) {
      expect(formatOpenActionsDate(bad, 'vi'), String(bad)).toBe('');
      expect(formatOpenActionsDate(bad, 'en'), String(bad)).toBe('');
    }
  });
});

describe('OpenActionsView behavioral hardening (#11654)', () => {
  let driver: ReturnType<typeof createDriver>;

  beforeEach(() => {
    resetHarness();
    driver = createDriver();
  });

  afterEach(() => {
    driver.unmount();
  });

  it('tags stale-session query aborts with isStaleSession=true and suppresses danger banner flashes', async () => {
    // 1. Pre-fetch unbound session throws tagged stale-session error
    runtimeHarness.boundUserId = null;
    driver.render(makeProps());
    let preErr: unknown = null;
    try {
      await queryHarness.registeredQuery!.queryFn({
        pageParam: 0,
        signal: new AbortController().signal,
      });
    } catch (err) {
      preErr = err;
    }
    expect(preErr).toBeInstanceOf(Error);
    expect((preErr as MockQueryError).message).toBe('stale-session');
    expect((preErr as MockQueryError).isStaleSession).toBe(true);
    expect(isStaleOpenActionsSessionError(preErr)).toBe(true);

    // 2. Post-fetch aborted signal throws tagged stale-session error
    resetHarness();
    driver = createDriver();
    const controller = new AbortController();
    actionsMock.loadOpenActionItems.mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, value: makeLoadedPage() };
    });
    driver.render(makeProps());
    let abortErr: unknown = null;
    try {
      await queryHarness.registeredQuery!.queryFn({
        pageParam: 0,
        signal: controller.signal,
      });
    } catch (err) {
      abortErr = err;
    }
    expect((abortErr as MockQueryError).isStaleSession).toBe(true);
    expect(isStaleOpenActionsSessionError(abortErr)).toBe(true);

    // 3. Rendering with a stale-session query error must NOT flash generic error banner or clear count
    resetHarness();
    driver = createDriver();
    const onAllCountChange = vi.fn();
    const onScopeRevoked = vi.fn();
    queryHarness.queryState = makeInfiniteQueryState({
      isError: true,
      error: Object.assign(new Error('stale-session'), { isStaleSession: true }),
    });
    const staleTree = driver.render(makeProps({ onAllCountChange, onScopeRevoked }));
    expect(collectStrings(staleTree)).not.toContain(t('meetings.openActions.error.generic'));
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onAllCountChange).not.toHaveBeenCalledWith(null);

    // 4. Real query error renders danger banner with alert a11y
    resetHarness();
    driver = createDriver();
    queryHarness.queryState = makeInfiniteQueryState({
      isError: true,
      error: Object.assign(new Error('network'), { reason: 'network' as const }),
    });
    const errTree = driver.render(makeProps());
    expect(collectStrings(errTree)).toContain(t('meetings.openActions.error.generic'));
    const dangerBanners = findElementsByType(errTree, stubComponents.Banner).filter(
      (b) => b.props['tone'] === 'danger',
    );
    expect(dangerBanners.length).toBe(1);
    expect(dangerBanners[0]!.props['accessibilityRole']).toBe('alert');
    expect(dangerBanners[0]!.props['accessibilityLiveRegion']).toBe('polite');
  });

  it('purges previous scope React Query caches and resets onAllCountChange on scope change and session drop', () => {
    const onAllCountChange = vi.fn();
    driver.render(makeProps({ orgSlug: ORG_A, userId: USER_1, onAllCountChange }));

    // Initial mount with valid bound session must not spuriously purge caches
    expect(queryHarness.removeQueries).not.toHaveBeenCalled();

    // Switch org from ORG_A to ORG_B -> purges ORG_A queries and resets count to null
    onAllCountChange.mockClear();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    driver.render(makeProps({ orgSlug: ORG_B, userId: USER_1, onAllCountChange }));
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
    const orgSwitchFilter = queryHarness.removeQueries.mock.calls[0]![0] as {
      predicate: (query: { queryKey: readonly unknown[] }) => boolean;
    };
    expect(orgSwitchFilter.predicate({ queryKey: ['meetings', 'open-actions', SERVER, ORG_A, USER_1] })).toBe(true);
    expect(orgSwitchFilter.predicate({ queryKey: ['meetings', 'open-actions', SERVER, ORG_B, USER_1] })).toBe(false);
    expect(onAllCountChange).toHaveBeenCalledWith(null);

    // Session drop via session.subscribe (sign-out / account mismatch) purges active scope & resets count
    queryHarness.removeQueries.mockClear();
    onAllCountChange.mockClear();
    runtimeHarness.boundUserId = null;
    runtimeHarness.sessionState = { status: 'signed-out', notice: 'revoked' };
    runtimeHarness.emitSessionChange();
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
    const dropFilter = queryHarness.removeQueries.mock.calls[0]![0] as {
      predicate: (query: { queryKey: readonly unknown[] }) => boolean;
    };
    expect(dropFilter.predicate({ queryKey: ['meetings', 'open-actions', SERVER, ORG_B, USER_1] })).toBe(true);
    expect(dropFilter.predicate({ queryKey: ['meetings', 'open-actions', SERVER, ORG_A, USER_1] })).toBe(false);
    expect(onAllCountChange).toHaveBeenCalledWith(null);
  });

  it('prevents duplicate fetchNextPage calls on double-tap and resets loadingMoreRef on reject, wipe, and unmount', async () => {
    // 1. Same-frame double-tap fires fetchNextPage only once
    const firstPageDef = createDeferred<{ isSuccess: boolean }>();
    const fetchNextPage = vi.fn(() => firstPageDef.promise);
    queryHarness.queryState = makeInfiniteQueryState({
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage,
    });
    let tree = driver.render(makeProps());
    const loadMoreBtn = findButtons(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.openActions.loadMore'),
    )[0];
    expect(loadMoreBtn).toBeDefined();

    press(loadMoreBtn);
    press(loadMoreBtn);
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    // Rejecting fetchNextPage releases lock cleanly without unhandled rejection
    firstPageDef.reject(new Error('transient network error'));
    await flushMicrotasks();

    // Retry succeeds after rejection released lock
    const secondPageDef = createDeferred<{ isSuccess: boolean }>();
    fetchNextPage.mockReturnValueOnce(secondPageDef.promise);
    press(loadMoreBtn);
    expect(fetchNextPage).toHaveBeenCalledTimes(2);

    // 2. Session invalidation wipes lock & bumps sequence so late settlement cannot unlock a new fetch
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();

    const thirdPageDef = createDeferred<{ isSuccess: boolean }>();
    fetchNextPage.mockReturnValueOnce(thirdPageDef.promise);
    const freshBtn = findButtons(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.openActions.loadMore'),
    )[0];
    press(freshBtn);
    expect(fetchNextPage).toHaveBeenCalledTimes(3);

    // Settling the superseded secondPageDef must NOT unlock the active thirdPageDef
    secondPageDef.resolve({ isSuccess: true });
    await flushMicrotasks();
    press(freshBtn);
    expect(fetchNextPage).toHaveBeenCalledTimes(3);

    // Settling thirdPageDef unlocks cleanly
    thirdPageDef.resolve({ isSuccess: true });
    await flushMicrotasks();
    press(freshBtn);
    expect(fetchNextPage).toHaveBeenCalledTimes(4);

    // 3. Unmount fences loadMoreRef so subsequent calls do nothing
    driver.unmount();
    press(freshBtn);
    expect(fetchNextPage).toHaveBeenCalledTimes(4);
  });

  it('sanitizes rendered card, dismiss Alert, entity chips, group headers, and Vy focus text with Hermes-safe helper and safe dates', async () => {
    const dirtyNoise = '\u202E\u200B\u0007\u{E0041}\uD83D';
    const nfdTitle = 'Gửi báo giá quý 4'.normalize('NFD');
    const nfdWho = 'Nguyễn Thị Lan'.normalize('NFD');
    const nfdWhen = 'Cuối tuần này'.normalize('NFD');
    const nfdMeeting = 'Họp giao ban'.normalize('NFD');
    const nfdSeat = 'Kinh doanh'.normalize('NFD');
    const nfdLink = 'Hợp đồng A'.normalize('NFD');

    const dirtyRow = makeRow({
      id: ITEM_1,
      title: `${dirtyNoise}${nfdTitle}\r\nnhanh`,
      who: `${dirtyNoise}${nfdWho}`,
      when: `${dirtyNoise}${nfdWhen}`,
      whenDate: '2026-02-31',
      heldAt: '2026-02-31T08:00:00.000Z',
      meetingTitle: `${dirtyNoise}${nfdMeeting}`,
      assigneeSeat: `${dirtyNoise}${nfdSeat}`,
      assigned: false,
      links: [
        { kind: 'deal', id: '00000000-0000-4000-8000-000000000701', name: `${dirtyNoise}${nfdLink}` },
        { kind: 'party', id: '00000000-0000-4000-8000-000000000702', name: '\u200B\u202E   ' },
      ],
      positions: [
        { id: SEAT_1, title: `${dirtyNoise}${nfdSeat}` },
        { id: SEAT_2, title: `${dirtyNoise}Kế toán` },
      ],
    });

    const dirtyPage = makeLoadedPage([dirtyRow], {
      partyOptions: [{ id: 'p-1', name: `${dirtyNoise}Công ty Alpha` }],
      dealOptions: [{ id: 'd-1', name: `${dirtyNoise}Đơn hàng Q4` }],
      projectOptions: [{ id: 'pr-1', name: `${dirtyNoise}Dự án Bắc` }],
    });
    dirtyPage.chartPositions = [
      { ...dirtyPage.chartPositions[0]!, title: `${dirtyNoise}${nfdSeat}` },
      { ...dirtyPage.chartPositions[1]!, title: `${dirtyNoise}Kế toán` },
    ];
    queryHarness.queryState = makeInfiniteQueryState({
      data: { pages: [dirtyPage], pageParams: [0] },
    });

    actionsMock.acceptOpenActionItem.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: Number.NaN,
    });
    actionsMock.pickOpenActionsFocus.mockResolvedValueOnce({
      ok: true,
      value: makeFocusAnswer({
        picks: [
          {
            id: ITEM_1,
            meetingId: MEETING_1,
            meetingTitle: `${dirtyNoise}${nfdMeeting}`,
            heldAt: '2026-02-31',
            title: `${dirtyNoise}${nfdTitle}`,
            whenDate: '2026-02-31',
            overdue: true,
            assigned: false,
            reason: `${dirtyNoise}Ưu tiên chốt hôm nay`,
          },
        ],
      }),
    });

    let tree = driver.render(makeProps());

    // Entity filter chips sanitized
    const chipLabels = findElementsByType(tree, stubComponents.ChoiceChip).map(
      (el) => el.props['label'] as string,
    );
    expect(chipLabels).toContain('Công ty Alpha');
    expect(chipLabels).toContain('Đơn hàng Q4');
    expect(chipLabels).toContain('Dự án Bắc');
    for (const label of chipLabels) {
      expect(label).not.toContain('\u202E');
      expect(label).not.toContain('\u200B');
    }

    // Trigger accept rate-limited with NaN retryAfterSeconds -> card feedback danger banner has alert a11y & safe text
    const fl = getFlatListProps(tree);
    const rowEntry = fl.data.find((entry) => entry['kind'] === 'row')!;
    const initialCardEl = fl.renderItem({ item: rowEntry });
    (initialCardEl.props['onAccept'] as (r: OpenActionItemRow, pos: string | null) => void)(
      dirtyRow,
      SEAT_1,
    );
    await flushMicrotasks();
    tree = driver.flush();

    const flAfterAccept = getFlatListProps(tree);
    const updatedCardEl = flAfterAccept.renderItem({
      item: flAfterAccept.data.find((entry) => entry['kind'] === 'row')!,
    });
    const renderedCard = renderFunctionElement(updatedCardEl);
    const cardStrings = collectStrings(renderedCard).join(' | ');
    expect(cardStrings).toContain('Gửi báo giá quý 4 nhanh');
    expect(cardStrings).toContain('Nguyễn Thị Lan');
    expect(cardStrings).toContain('Cuối tuần này');
    expect(cardStrings).toContain('Họp giao ban');
    expect(cardStrings).toContain('Hợp đồng A');
    expect(cardStrings).toContain('Kinh doanh');
    expect(cardStrings).toContain('Kế toán');
    expect(cardStrings).not.toContain('\u202E');
    expect(cardStrings).not.toContain('\u200B');
    expect(cardStrings).not.toContain('\uD83D');
    expect(cardStrings).not.toContain('31/02/2026');
    expect(cardStrings).not.toContain('NaN');
    expect(cardStrings).toContain(t('meetings.detail.error.rateLimited'));

    // Per-card feedback danger banner exposes alert a11y
    const cardBanners = findElementsByType(renderedCard, stubComponents.Banner);
    expect(cardBanners.length).toBe(1);
    expect(cardBanners[0]!.props['tone']).toBe('danger');
    expect(cardBanners[0]!.props['accessibilityRole']).toBe('alert');
    expect(cardBanners[0]!.props['accessibilityLiveRegion']).toBe('polite');

    // Trigger dismiss Alert -> body title is sanitized
    (updatedCardEl.props['onDismiss'] as (r: OpenActionItemRow) => void)(dirtyRow);
    expect(alertMock).toHaveBeenCalledTimes(1);
    const alertBody = alertMock.mock.calls[0]![1] as string;
    expect(alertBody).toContain('Gửi báo giá quý 4 nhanh');
    expect(alertBody).not.toContain('\u202E');
    expect(alertBody).not.toContain('\u200B');
    expect(alertBody).not.toContain('\uD83D');

    // Group header rendering sanitizes dirty item.title and item.subtitle
    const dirtyMeetingHeaderEl = flAfterAccept.renderItem({
      item: {
        kind: 'header',
        key: 'hdr-m',
        title: `${dirtyNoise}${nfdMeeting}`,
        subtitle: `${dirtyNoise}20/12/2026`,
        count: 2,
        meetingId: MEETING_1,
      },
    });
    const meetingHeaderStrings = collectStrings(dirtyMeetingHeaderEl).join(' | ');
    expect(meetingHeaderStrings).toContain('Họp giao ban (20/12/2026)');
    expect(meetingHeaderStrings).not.toContain('\u202E');
    expect(meetingHeaderStrings).not.toContain('\u200B');

    const dirtyOwnerHeaderEl = flAfterAccept.renderItem({
      item: {
        kind: 'header',
        key: 'hdr-o',
        title: `${dirtyNoise}${nfdWho}`,
        subtitle: null,
        count: 1,
        meetingId: null,
      },
    });
    const ownerHeaderStrings = collectStrings(dirtyOwnerHeaderEl).join(' | ');
    expect(ownerHeaderStrings).toContain('Nguyễn Thị Lan');
    expect(ownerHeaderStrings).not.toContain('\u202E');

    // Vy focus panel sanitizes pick title/reason/meetingTitle and drops invalid whenDate
    press(
      findButtons(tree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button'))[0],
    );
    await flushMicrotasks();
    tree = driver.flush();
    const focusStrings = collectStrings(tree).join(' | ');
    expect(focusStrings).toContain('1. Gửi báo giá quý 4');
    expect(focusStrings).toContain('Ưu tiên chốt hôm nay');
    expect(focusStrings).not.toContain('31/02/2026');
    expect(focusStrings).not.toContain('\u202E');
  });

  it('exposes accessibilityRole="alert" and accessibilityLiveRegion="polite" on focusError, bannerNotice, revocation, offline, viewer, and rate-limited banners', async () => {
    // 1. focusError with fractional retryAfterSeconds clamps to finite positive integer and sets alert a11y
    actionsMock.pickOpenActionsFocus.mockResolvedValueOnce({
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: 4.2,
    });
    let tree = driver.render(makeProps());
    press(
      findButtons(tree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button'))[0],
    );
    await flushMicrotasks();
    tree = driver.flush();
    const focusBanner = findElementsByType(tree, stubComponents.Banner).find((b) =>
      collectStrings(b).some((s) => s.includes('5')),
    );
    expect(focusBanner).toBeDefined();
    expect(focusBanner!.props['accessibilityRole']).toBe('alert');
    expect(focusBanner!.props['accessibilityLiveRegion']).toBe('polite');

    // 2. bannerNotice (from share action) sets alert a11y
    press(
      findButtons(tree, stubComponents.SecondaryButton, t('meetings.openActions.shareButton'))[0],
    );
    await flushMicrotasks();
    tree = driver.flush();
    const noticeBanner = findElementsByType(tree, stubComponents.Banner).find((b) =>
      collectStrings(b).includes(t('meetings.openActions.shareCopied')),
    );
    expect(noticeBanner).toBeDefined();
    expect(noticeBanner!.props['accessibilityRole']).toBe('alert');
    expect(noticeBanner!.props['accessibilityLiveRegion']).toBe('polite');

    // 3. Viewer, module-disabled, auth/forbidden, offline, and query rate-limited banners all set alert + polite
    const cases: Array<{
      name: string;
      props: Partial<ViewProps>;
      queryOverrides?: Partial<MockInfiniteQueryState>;
      expectedText: string;
    }> = [
      {
        name: 'viewer',
        props: { role: 'viewer' },
        expectedText: t('meetings.openActions.viewerReadOnly'),
      },
      {
        name: 'offline',
        props: { isReadOnly: true },
        expectedText: t('meetings.openActions.offlineBanner'),
      },
      {
        name: 'module-disabled',
        props: {},
        queryOverrides: {
          isError: true,
          error: Object.assign(new Error('module-disabled'), { reason: 'module-disabled' as const }),
        },
        expectedText: t('meetings.moduleDisabled'),
      },
      {
        name: 'auth-forbidden',
        props: {},
        queryOverrides: {
          isError: true,
          error: Object.assign(new Error('auth'), { reason: 'auth' as const }),
        },
        expectedText: t('meetings.detail.error.forbidden'),
      },
      {
        name: 'rate-limited-clamped',
        props: {},
        queryOverrides: {
          isError: true,
          error: Object.assign(new Error('rate-limited'), {
            reason: 'rate-limited' as const,
            retryAfterSeconds: 9.1,
          }),
        },
        expectedText: t('meetings.detail.error.rateLimitedWait', { seconds: '10' }),
      },
      {
        name: 'rate-limited-non-finite-fallback',
        props: {},
        queryOverrides: {
          isError: true,
          error: Object.assign(new Error('rate-limited'), {
            reason: 'rate-limited' as const,
            retryAfterSeconds: Number.POSITIVE_INFINITY,
          }),
        },
        expectedText: t('meetings.detail.error.rateLimited'),
      },
    ];

    for (const c of cases) {
      resetHarness();
      driver = createDriver();
      if (c.queryOverrides) {
        queryHarness.queryState = makeInfiniteQueryState(c.queryOverrides);
      }
      const rendered = driver.render(makeProps(c.props));
      const matched = findElementsByType(rendered, stubComponents.Banner).find((b) =>
        collectStrings(b).includes(c.expectedText),
      );
      expect(matched, c.name).toBeDefined();
      expect(matched!.props['accessibilityRole'], c.name).toBe('alert');
      expect(matched!.props['accessibilityLiveRegion'], c.name).toBe('polite');
      driver.unmount();
    }
  });

  it('enforces Hermes regex hygiene, SPDX header, no contract imports, no console calls, and zero em/en dashes', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'OpenActionsView.tsx'),
      'utf8',
    );
    expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(src).toContain("from './hermes-unicode.ts'");
    expect(src).toContain('sanitizeHermesDisplayLine');

    const forbiddenRegexTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;
    for (const token of forbiddenRegexTokens) {
      expect(src, `must not contain ${token}`).not.toContain(token);
    }
    expect(src).not.toContain(['@ludy', 'kernel-contract'].join('/'));
    expect(src).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\b/);
    expect(src).not.toContain('\u2014');
    expect(src).not.toContain('\u2013');
    expect(src).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)\b/u);
  });
});
