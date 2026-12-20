// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile OpenActionsView (#10526):
// 1. Fail-closed user binding (boundUserId === userId, non-empty) and full local-state wipe on session invalidation.
// 2. Epoch/tenant/mount fencing for onKernelError across all 4 RPC calls (load, accept, dismiss, focus).
// 3. Consistent fail-closed revocation teardown (module-disabled / auth) in accept & dismiss handlers, plus
//    user-scoped query invalidation in invalidateRowQueries and conflict refetches.
// 4. Synchronous ref locks for Vy focus (focusBusyRef + stale answer clearing), checklist share
//    (sharingChecklistRef + try/catch/finally), dismiss Alert.alert (dismissAlertOpenRef + full epoch check),
//    and refresh (revoked + concurrent in-flight guards).
// 5. Debounced search callback fencing across unmount, scope switch, and cache epoch bumps.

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
import {
  MEETING_SEARCH_DEBOUNCE_MS,
  type OpenActionItemRow,
  type OpenFocusAnswer,
} from '../src/screens/meetings/model.ts';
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

const hookDriver = vi.hoisted(() => ({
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
  removeQueries: vi.fn(),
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
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        const next = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
        if (!Object.is(prev, next)) {
          hookDriver.states[idx] = next;
          hookDriver.dirty = true;
        }
      };
      return [hookDriver.states[idx] as S, setState] as const;
    }) as unknown as typeof actual.useState,
    useRef: (<T,>(initialValue?: T) => {
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useMemo: (<T,>(factory: () => T, deps: readonly unknown[] | undefined) => {
      const idx = hookDriver.memoCursor++;
      const existing = hookDriver.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookDriver.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    }) as typeof actual.useMemo,
    useCallback: (<T extends (...args: never[]) => unknown>(
      fn: T,
      deps: readonly unknown[] | undefined,
    ) => {
      const idx = hookDriver.callbackCursor++;
      const existing = hookDriver.callbacks[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.callbacks[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
    }) as unknown as typeof actual.useCallback,
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      const idx = hookDriver.effectCursor++;
      const existing = hookDriver.effects[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.pendingEffects.push({ idx, effect, deps });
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
  buildOpenActionsQueryScope,
  isOpenActionsBoundUser,
  isOpenActionsQueryEnabled,
  isOpenActionsRevocationReason,
  isOpenActionsSessionBound,
  shouldClearOpenFocusAnswerOnFailure,
  shouldCommitOpenActionsDebouncedQuery,
  shouldReportOpenActionsKernelError,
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
const ITEM_2 = '00000000-0000-4000-8000-000000000402';
const SEAT_1 = '00000000-0000-4000-8000-000000000501';
const TASK_1 = '00000000-0000-4000-8000-000000000601';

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

function makeLoadedPage(rows: OpenActionItemRow[] = [makeRow()]): LoadedOpenActionItems {
  return {
    result: {
      rows,
      totalOpen: rows.length,
      overdueCount: rows.filter((r) => r.overdue).length,
      hasMore: false,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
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

function makeQueryError(reason: MeetingActionFailureReason): MockQueryError {
  return Object.assign(new Error(reason), { reason, retryAfterSeconds: null });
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

function currentQueryState(): MockInfiniteQueryState {
  return queryHarness.queryState as MockInfiniteQueryState;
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
  refreshControl: ReactElement<Record<string, unknown>>;
} {
  const flatLists = findElementsByType(tree, stubComponents.FlatList);
  expect(flatLists.length).toBe(1);
  return flatLists[0]!.props as {
    data: Array<Record<string, unknown>>;
    renderItem: (info: { item: Record<string, unknown> }) => ReactElement<Record<string, unknown>>;
    refreshControl: ReactElement<Record<string, unknown>>;
  };
}

function getRowCardProps(tree: ReactNode, rowId: string): Record<string, unknown> {
  const fl = getFlatListProps(tree);
  const entry = fl.data.find(
    (item) => item['kind'] === 'row' && (item['row'] as OpenActionItemRow).id === rowId,
  );
  if (!entry) {
    throw new Error(`Expected row ${rowId} in FlatList data`);
  }
  const cardEl = fl.renderItem({ item: entry });
  return cardEl.props;
}

function createDriver() {
  let latestProps: ViewProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: ViewProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.callbackCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = OpenActionsView(props);
    latestTree = tree;
    for (const item of hookDriver.pendingEffects.splice(0)) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup: item.effect() };
    }
    return tree;
  }

  function render(props: ViewProps): ReactNode {
    let tree = renderOnce(props);
    for (let i = 0; i < 8 && hookDriver.dirty; i += 1) {
      tree = renderOnce(props);
    }
    return tree;
  }

  function flush(): ReactNode {
    if (!latestProps) throw new Error('Render before flush');
    return render(latestProps);
  }

  function unmount(): void {
    for (const rec of hookDriver.effects) {
      if (rec && typeof rec.cleanup === 'function') rec.cleanup();
    }
    hookDriver.effects = [];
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
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.memos = [];
  hookDriver.memoCursor = 0;
  hookDriver.callbacks = [];
  hookDriver.callbackCursor = 0;
  hookDriver.effects = [];
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;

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

describe('OpenActionsView pure guard helpers (#10526)', () => {
  it('fails closed in isOpenActionsBoundUser and isOpenActionsSessionBound when user or org binding is absent', () => {
    expect(isOpenActionsBoundUser(null, USER_1)).toBe(false);
    expect(isOpenActionsBoundUser(USER_1, null)).toBe(false);
    expect(isOpenActionsBoundUser('', '')).toBe(false);
    expect(isOpenActionsBoundUser('   ', '   ')).toBe(false);
    expect(isOpenActionsBoundUser(USER_2, USER_1)).toBe(false);
    expect(isOpenActionsBoundUser(USER_1, USER_1)).toBe(true);

    const activeState: SessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    expect(
      isOpenActionsSessionBound({
        sessionState: activeState,
        boundUserId: null,
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      }),
    ).toBe(false);
    expect(
      isOpenActionsSessionBound({
        sessionState: { ...activeState, readOnly: true },
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      }),
    ).toBe(false);
    expect(
      isOpenActionsSessionBound({
        sessionState: { status: 'signed-out', notice: null },
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      }),
    ).toBe(false);
    expect(
      isOpenActionsSessionBound({
        sessionState: activeState,
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: '   ',
        userId: USER_1,
      }),
    ).toBe(false);
    expect(
      isOpenActionsSessionBound({
        sessionState: activeState,
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      }),
    ).toBe(true);
  });

  it('gates query enabled state, kernel error reporting, user-scoped invalidation keys, and debounced search commits', () => {
    expect(
      isOpenActionsQueryEnabled({ isReadOnly: false, isActiveTab: true, role: 'member', sessionBound: true }),
    ).toBe(true);
    expect(
      isOpenActionsQueryEnabled({ isReadOnly: false, isActiveTab: true, role: 'member', sessionBound: false }),
    ).toBe(false);
    expect(
      isOpenActionsQueryEnabled({ isReadOnly: false, isActiveTab: true, role: 'viewer', sessionBound: true }),
    ).toBe(false);

    const activeState: SessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    expect(
      shouldReportOpenActionsKernelError({
        mounted: true,
        currentEpoch: 3,
        startEpoch: 3,
        currentScope: `${SERVER}:${ORG_A}:${USER_1}`,
        activeScope: `${SERVER}:${ORG_A}:${USER_1}`,
        sessionState: activeState,
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      }),
    ).toBe(true);
    expect(
      shouldReportOpenActionsKernelError({
        mounted: false,
        currentEpoch: 3,
        startEpoch: 3,
        sessionState: activeState,
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      }),
    ).toBe(false);
    expect(
      shouldReportOpenActionsKernelError({
        mounted: true,
        currentEpoch: 4,
        startEpoch: 3,
        sessionState: activeState,
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      }),
    ).toBe(false);
    expect(
      shouldReportOpenActionsKernelError({
        mounted: true,
        currentEpoch: 3,
        startEpoch: 3,
        sessionState: activeState,
        boundUserId: null,
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      }),
    ).toBe(false);

    expect(buildOpenActionsQueryScope({ serverUrl: SERVER, orgSlug: ORG_A, userId: null })).toBeNull();
    expect(buildOpenActionsQueryScope({ serverUrl: SERVER, orgSlug: '', userId: USER_1 })).toBeNull();
    expect(buildOpenActionsQueryScope({ serverUrl: SERVER, orgSlug: ORG_A, userId: '   ' })).toBeNull();
    const scope = buildOpenActionsQueryScope({ serverUrl: SERVER, orgSlug: ORG_A, userId: USER_1 });
    expect(scope?.openActionsPrefix).toEqual(['meetings', 'open-actions', SERVER, ORG_A, USER_1]);
    expect(scope?.prepPrefix).toEqual(['meetings', 'prep', SERVER, ORG_A, USER_1]);
    expect(scope?.digestPrefix).toEqual(['meetings', 'digest', SERVER, ORG_A, USER_1]);
    expect(scope?.detailKey(MEETING_1)).toEqual(['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1]);

    expect(
      shouldCommitOpenActionsDebouncedQuery({
        mounted: true,
        currentScope: 'a',
        activeScope: 'a',
        currentEpoch: 1,
        startEpoch: 1,
      }),
    ).toBe(true);
    expect(
      shouldCommitOpenActionsDebouncedQuery({
        mounted: false,
        currentScope: 'a',
        activeScope: 'a',
        currentEpoch: 1,
        startEpoch: 1,
      }),
    ).toBe(false);
    expect(
      shouldCommitOpenActionsDebouncedQuery({
        mounted: true,
        currentScope: 'b',
        activeScope: 'a',
        currentEpoch: 1,
        startEpoch: 1,
      }),
    ).toBe(false);
    expect(
      shouldCommitOpenActionsDebouncedQuery({
        mounted: true,
        currentScope: 'a',
        activeScope: 'a',
        currentEpoch: 2,
        startEpoch: 1,
      }),
    ).toBe(false);

    expect(isOpenActionsRevocationReason('module-disabled')).toBe(true);
    expect(isOpenActionsRevocationReason('auth')).toBe(true);
    expect(isOpenActionsRevocationReason('rate-limited')).toBe(false);
    expect(shouldClearOpenFocusAnswerOnFailure('ai-budget')).toBe(true);
    expect(shouldClearOpenFocusAnswerOnFailure('ai-stopped')).toBe(true);
    expect(shouldClearOpenFocusAnswerOnFailure('rate-limited')).toBe(false);
  });
});

describe('OpenActionsView behavioral hardening (#10526)', () => {
  let driver: ReturnType<typeof createDriver>;

  beforeEach(() => {
    resetHarness();
    driver = createDriver();
  });

  afterEach(() => {
    driver.unmount();
    vi.useRealTimers();
  });

  it('fails closed when boundUserId is null or userId is null, then enables query once bound', async () => {
    runtimeHarness.boundUserId = null;
    const onAllCountChange = vi.fn();
    const tree = driver.render(makeProps({ onAllCountChange }));

    expect(queryHarness.registeredQuery?.enabled).toBe(false);
    expect(getFlatListProps(tree).data).toEqual([]);
    expect(onAllCountChange).toHaveBeenCalledWith(null);

    await expect(
      queryHarness.registeredQuery!.queryFn({
        pageParam: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadOpenActionItems).not.toHaveBeenCalled();

    // Binding the matching user notifies session.subscribe and unlocks the query.
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    const boundTree = driver.flush();
    expect(queryHarness.registeredQuery?.enabled).toBe(true);
    expect(getFlatListProps(boundTree).data.length).toBe(1);
  });

  it('wipes all view-local state and cancels pending handles on session invalidation', async () => {
    vi.useFakeTimers();
    const row1 = makeRow({ id: ITEM_1 });
    const row2 = makeRow({ id: ITEM_2, title: 'Gọi lại nhà cung cấp' });
    queryHarness.queryState = makeInfiniteQueryState({
      data: { pages: [makeLoadedPage([row1, row2])], pageParams: [0] },
    });

    actionsMock.acceptOpenActionItem.mockResolvedValueOnce({
      ok: true,
      value: { taskId: TASK_1 },
    });
    actionsMock.pickOpenActionsFocus.mockResolvedValueOnce({
      ok: true,
      value: makeFocusAnswer(),
    });

    let tree = driver.render(makeProps());

    // Populate acceptedIds + itemFeedback
    const card1 = getRowCardProps(tree, ITEM_1);
    (card1['onAccept'] as (r: OpenActionItemRow, pos: string | null) => void)(row1, SEAT_1);
    await flushMicrotasks();
    tree = driver.flush();
    expect(getRowCardProps(tree, ITEM_1)['acceptedLocally']).toBe(true);
    expect(getRowCardProps(tree, ITEM_1)['feedback']).toBeTruthy();

    // Populate focusAnswer
    press(findButtons(tree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button'))[0]);
    await flushMicrotasks();
    tree = driver.flush();
    expect(collectStrings(tree)).toContain(t('meetings.openActions.focus.byVy'));

    // Populate bannerNotice via share
    press(findButtons(tree, stubComponents.SecondaryButton, t('meetings.openActions.shareButton'))[0]);
    await flushMicrotasks();
    tree = driver.flush();
    expect(collectStrings(tree)).toContain(t('meetings.openActions.shareCopied'));

    // Populate rawQuery + pending debouncer + dismissAlertOpenRef
    const input = findElementsByType(tree, stubComponents.TextInput)[0]!;
    (input.props['onChangeText'] as (v: string) => void)('báo giá');
    const card2 = getRowCardProps(tree, ITEM_2);
    (card2['onDismiss'] as (r: OpenActionItemRow) => void)(row2);
    expect(alertMock).toHaveBeenCalledTimes(1);
    tree = driver.flush();
    expect(findElementsByType(tree, stubComponents.TextInput)[0]!.props['value']).toBe('báo giá');

    // Invalidate session (boundUserId becomes null): wipe ALL local state and cancel debouncer
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();

    // Advance timers past debounce window: cancelled debouncer must not restore debouncedQuery
    vi.advanceTimersByTime(MEETING_SEARCH_DEBOUNCE_MS + 50);
    tree = driver.flush();

    expect(findElementsByType(tree, stubComponents.TextInput)[0]!.props['value']).toBe('');
    expect(queryHarness.registeredQuery?.queryKey[7]).toBe('');
    expect(collectStrings(tree)).not.toContain(t('meetings.openActions.focus.byVy'));
    expect(collectStrings(tree)).not.toContain(t('meetings.openActions.shareCopied'));

    // Re-bind user to inspect cleared row state and confirm dismissAlertOpenRef was reset
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();
    expect(getRowCardProps(tree, ITEM_1)['acceptedLocally']).toBe(false);
    expect(getRowCardProps(tree, ITEM_1)['feedback']).toBeNull();
    (getRowCardProps(tree, ITEM_2)['onDismiss'] as (r: OpenActionItemRow) => void)(row2);
    expect(alertMock).toHaveBeenCalledTimes(2);
  });

  it('wipes dismissedIds and unlocks in-flight actingItem/focus/share refs on session invalidation', async () => {
    const row1 = makeRow({ id: ITEM_1 });
    const row2 = makeRow({ id: ITEM_2, title: 'Chốt hợp đồng năm 2027' });
    queryHarness.queryState = makeInfiniteQueryState({
      data: { pages: [makeLoadedPage([row1, row2])], pageParams: [0] },
    });

    // Dismiss row1 first so dismissedIds[ITEM_1] = true
    actionsMock.dismissMeetingActionItem.mockResolvedValueOnce({ ok: true, value: { dismissed: true } });
    let tree = driver.render(makeProps());
    (getRowCardProps(tree, ITEM_1)['onDismiss'] as (r: OpenActionItemRow) => void)(row1);
    const dismissButtons = alertMock.mock.calls[0]![2] as AlertButtonSpec[];
    dismissButtons.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();
    tree = driver.flush();
    expect(getFlatListProps(tree).data.length).toBe(1);

    // Start in-flight focus, share, and accept concurrently before invalidating session
    const pendingFocus = createDeferred<{ ok: true; value: OpenFocusAnswer }>();
    const pendingShare = createDeferred<CopyOrShareOutcome>();
    const pendingAccept = createDeferred<{ ok: true; value: { taskId: string } }>();
    actionsMock.pickOpenActionsFocus.mockReturnValueOnce(pendingFocus.promise);
    shareMock.copyOrShareQuoteText.mockReturnValueOnce(pendingShare.promise);
    actionsMock.acceptOpenActionItem.mockReturnValueOnce(pendingAccept.promise);

    press(findButtons(tree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button'))[0]);
    press(findButtons(tree, stubComponents.SecondaryButton, t('meetings.openActions.shareButton'))[0]);
    (getRowCardProps(tree, ITEM_2)['onAccept'] as (r: OpenActionItemRow, pos: string | null) => void)(
      row2,
      SEAT_1,
    );
    tree = driver.flush();
    expect(getRowCardProps(tree, ITEM_2)['acceptBusy']).toBe(true);

    // Sign out session: wipes dismissedIds and resets all in-flight locks + bumps seq refs
    runtimeHarness.sessionState = { status: 'signed-out', notice: 'revoked' };
    runtimeHarness.boundUserId = null;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();

    // Late resolutions from superseded session must be ignored
    pendingFocus.resolve({ ok: true, value: makeFocusAnswer() });
    pendingShare.resolve('copied');
    pendingAccept.resolve({ ok: true, value: { taskId: TASK_1 } });
    await flushMicrotasks();

    // Re-activate session: row1 reappears (dismissedIds cleared) and all locks are unlocked
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    tree = driver.flush();
    expect(getFlatListProps(tree).data.length).toBe(2);
    expect(getRowCardProps(tree, ITEM_2)['acceptBusy']).toBe(false);
    expect(collectStrings(tree)).not.toContain(t('meetings.openActions.focus.byVy'));
    expect(collectStrings(tree)).not.toContain(t('meetings.openActions.shareCopied'));
  });

  it('fences onKernelError across all 4 RPC calls so superseded sessions cannot poison active session', async () => {
    const loadDef = createDeferred<{ ok: false; reason: 'auth' }>();
    const acceptDef = createDeferred<{ ok: false; reason: 'auth' }>();
    const dismissDef = createDeferred<{ ok: false; reason: 'auth' }>();
    const focusDef = createDeferred<{ ok: false; reason: 'auth' }>();

    const capturedErrors: Record<string, ((err: unknown) => void) | undefined> = {};

    actionsMock.loadOpenActionItems.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedErrors['load'] = deps.onKernelError;
        return loadDef.promise;
      },
    );
    actionsMock.acceptOpenActionItem.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedErrors['accept'] = deps.onKernelError;
        return acceptDef.promise;
      },
    );
    actionsMock.dismissMeetingActionItem.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedErrors['dismiss'] = deps.onKernelError;
        return dismissDef.promise;
      },
    );
    actionsMock.pickOpenActionsFocus.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedErrors['focus'] = deps.onKernelError;
        return focusDef.promise;
      },
    );

    const row = makeRow();
    const tree = driver.render(makeProps());

    // 1. Start loadOpenActionItems
    const loadPromise = queryHarness.registeredQuery!.queryFn({
      pageParam: 0,
      signal: new AbortController().signal,
    });

    // 2. Start focus
    press(findButtons(tree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button'))[0]);

    // 3. Start accept
    const card = getRowCardProps(tree, ITEM_1);
    (card['onAccept'] as (r: OpenActionItemRow, pos: string | null) => void)(row, SEAT_1);
    await flushMicrotasks();

    // Verify active same-epoch error IS forwarded
    const liveErr = new Error('live-401');
    capturedErrors['load']?.(liveErr);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(liveErr);
    runtimeHarness.reportKernelError.mockClear();

    // Advance epoch / switch org: late 401/403 from load, accept, focus must all be ignored
    runtimeHarness.epoch = 2;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    capturedErrors['load']?.(new Error('stale-load-401'));
    capturedErrors['accept']?.(new Error('stale-accept-401'));
    capturedErrors['focus']?.(new Error('stale-focus-401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    loadDef.resolve({ ok: false, reason: 'auth' });
    acceptDef.resolve({ ok: false, reason: 'auth' });
    focusDef.resolve({ ok: false, reason: 'auth' });
    await expect(loadPromise).rejects.toThrow('stale-session');
    await flushMicrotasks();

    // 4. Test dismissMeetingActionItem onKernelError fencing (active then unmounted)
    runtimeHarness.epoch = 3;
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
    runtimeHarness.boundUserId = USER_1;
    const freshTree = driver.render(makeProps());
    (getRowCardProps(freshTree, ITEM_1)['onDismiss'] as (r: OpenActionItemRow) => void)(row);
    const buttons = alertMock.mock.calls.at(-1)?.[2] as AlertButtonSpec[];
    buttons.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();

    expect(typeof capturedErrors['dismiss']).toBe('function');
    driver.unmount();
    capturedErrors['dismiss']?.(new Error('unmounted-dismiss-401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    dismissDef.resolve({ ok: false, reason: 'auth' });
    await flushMicrotasks();
  });

  it('performs fail-closed revocation teardown in handleAcceptRow and handleExecuteDismiss for module-disabled and auth', async () => {
    const reasons: Array<'module-disabled' | 'auth'> = ['module-disabled', 'auth'];
    for (const reason of reasons) {
      resetHarness();
      driver = createDriver();
      const onScopeRevoked = vi.fn();
      const row = makeRow();
      actionsMock.acceptOpenActionItem.mockResolvedValueOnce({ ok: false, reason });

      let tree = driver.render(makeProps({ onScopeRevoked }));
      (getRowCardProps(tree, ITEM_1)['onAccept'] as (r: OpenActionItemRow, pos: string | null) => void)(
        row,
        SEAT_1,
      );
      await flushMicrotasks();
      tree = driver.flush();

      expect(runtimeHarness.clearScope).toHaveBeenCalledWith({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      });
      expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
      expect(onScopeRevoked).toHaveBeenCalledWith(reason);
      expect(queryHarness.registeredQuery?.enabled).toBe(false);
      expect(getFlatListProps(tree).data).toEqual([]);
      expect(collectStrings(tree)).toContain(
        reason === 'module-disabled'
          ? t('meetings.moduleDisabled')
          : t('meetings.detail.error.forbidden'),
      );

      // Re-authenticating / emitting a fresh active session clears revokedReason and re-enables queries
      runtimeHarness.emitSessionChange();
      const recoveredTree = driver.flush();
      expect(queryHarness.registeredQuery?.enabled).toBe(true);
      expect(getFlatListProps(recoveredTree).data.length).toBe(1);
      driver.unmount();
    }

    for (const reason of reasons) {
      resetHarness();
      driver = createDriver();
      const onScopeRevoked = vi.fn();
      const row = makeRow();
      actionsMock.dismissMeetingActionItem.mockResolvedValueOnce({ ok: false, reason });

      let tree = driver.render(makeProps({ onScopeRevoked }));
      (getRowCardProps(tree, ITEM_1)['onDismiss'] as (r: OpenActionItemRow) => void)(row);
      const buttons = alertMock.mock.calls[0]![2] as AlertButtonSpec[];
      buttons.find((b) => b.style === 'destructive')?.onPress?.();
      await flushMicrotasks();
      tree = driver.flush();

      expect(runtimeHarness.clearScope).toHaveBeenCalledWith({
        serverUrl: SERVER,
        orgSlug: ORG_A,
        userId: USER_1,
      });
      expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
      expect(onScopeRevoked).toHaveBeenCalledWith(reason);
      driver.unmount();
    }
  });

  it('scopes row query invalidations strictly to (serverUrl, orgSlug, userId) on success and conflict', async () => {
    const row = makeRow();
    actionsMock.acceptOpenActionItem.mockResolvedValueOnce({
      ok: true,
      value: { taskId: TASK_1 },
    });

    const tree = driver.render(makeProps());
    (getRowCardProps(tree, ITEM_1)['onAccept'] as (r: OpenActionItemRow, pos: string | null) => void)(
      row,
      SEAT_1,
    );
    await flushMicrotasks();

    const keys = queryHarness.invalidateQueries.mock.calls.map(
      (call) => (call[0] as { queryKey: readonly unknown[] }).queryKey,
    );
    expect(keys).toEqual([
      ['meetings', 'open-actions', SERVER, ORG_A, USER_1],
      ['meetings', 'detail', SERVER, ORG_A, USER_1, MEETING_1],
      ['meetings', 'prep', SERVER, ORG_A, USER_1],
      ['meetings', 'digest', SERVER, ORG_A, USER_1],
    ]);

    // Conflict invalidation on already-dismissed must also include USER_1
    queryHarness.invalidateQueries.mockClear();
    actionsMock.dismissMeetingActionItem.mockResolvedValueOnce({
      ok: false,
      reason: 'already-dismissed',
    });
    const updatedTree = driver.flush();
    (getRowCardProps(updatedTree, ITEM_1)['onDismiss'] as (r: OpenActionItemRow) => void)(row);
    const buttons = alertMock.mock.calls[0]![2] as AlertButtonSpec[];
    buttons.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();

    expect(queryHarness.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(queryHarness.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['meetings', 'open-actions', SERVER, ORG_A, USER_1],
    });
  });

  it('locks handleRunOpenFocus against double-taps, bails on revoked state, and clears stale focusAnswer on rerun/ai-budget/ai-stopped', async () => {
    const firstFocus = createDeferred<{ ok: true; value: OpenFocusAnswer }>();
    actionsMock.pickOpenActionsFocus.mockReturnValueOnce(firstFocus.promise);

    let tree = driver.render(makeProps());
    const focusBtn = findButtons(
      tree,
      stubComponents.PrimaryButton,
      t('meetings.openActions.focus.button'),
    )[0];

    // Same-frame rapid double-tap must fire pickOpenActionsFocus only once
    press(focusBtn);
    press(focusBtn);
    expect(actionsMock.pickOpenActionsFocus).toHaveBeenCalledTimes(1);

    firstFocus.resolve({ ok: true, value: makeFocusAnswer() });
    await flushMicrotasks();
    tree = driver.flush();
    expect(collectStrings(tree)).toContain(t('meetings.openActions.focus.byVy'));

    // Starting a new run immediately clears stale focusAnswer and handles ai-budget cleanly
    const secondFocus = createDeferred<{ ok: false; reason: 'ai-budget' }>();
    actionsMock.pickOpenActionsFocus.mockReturnValueOnce(secondFocus.promise);
    press(
      findButtons(tree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button'))[0],
    );
    tree = driver.flush();
    expect(collectStrings(tree)).not.toContain(t('meetings.openActions.focus.byVy'));

    secondFocus.resolve({ ok: false, reason: 'ai-budget' });
    await flushMicrotasks();
    tree = driver.flush();
    expect(collectStrings(tree)).not.toContain(t('meetings.openActions.focus.byVy'));
    expect(collectStrings(tree)).toContain(t('meetings.detail.vy.codes.AI_BUDGET_EXHAUSTED'));

    // ai-stopped also leaves focusAnswer cleared and surfaces error
    actionsMock.pickOpenActionsFocus.mockResolvedValueOnce({ ok: false, reason: 'ai-stopped' });
    press(
      findButtons(tree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button'))[0],
    );
    await flushMicrotasks();
    tree = driver.flush();
    expect(collectStrings(tree)).not.toContain(t('meetings.openActions.focus.byVy'));
    expect(collectStrings(tree)).toContain(t('meetings.detail.vy.codes.AI_STOPPED'));

    // AI-off deterministic rules fallback works cleanly
    actionsMock.pickOpenActionsFocus.mockResolvedValueOnce({
      ok: true,
      value: makeFocusAnswer({ by: 'rules', why: 'off' }),
    });
    press(
      findButtons(tree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button'))[0],
    );
    await flushMicrotasks();
    tree = driver.flush();
    expect(collectStrings(tree)).toContain(t('meetings.openActions.focus.byRules'));

    // Revoked state (module-disabled and auth/forbidden) hides focus controls and bails early
    for (const reason of ['module-disabled', 'auth'] as const) {
      resetHarness();
      driver = createDriver();
      queryHarness.queryState = makeInfiniteQueryState({
        isError: true,
        error: makeQueryError(reason),
      });
      const revokedTree = driver.render(makeProps());
      expect(
        findButtons(revokedTree, stubComponents.PrimaryButton, t('meetings.openActions.focus.button')),
      ).toHaveLength(0);
      expect(actionsMock.pickOpenActionsFocus).not.toHaveBeenCalled();
      driver.unmount();
    }
  });

  it('locks handleShareChecklist against double-taps and recovers cleanly when copyOrShareQuoteText rejects', async () => {
    const firstShare = createDeferred<CopyOrShareOutcome>();
    shareMock.copyOrShareQuoteText.mockReturnValueOnce(firstShare.promise);

    let tree = driver.render(makeProps());
    const shareBtn = findButtons(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.openActions.shareButton'),
    )[0];

    // Same-frame double-tap only starts one share
    press(shareBtn);
    press(shareBtn);
    expect(shareMock.copyOrShareQuoteText).toHaveBeenCalledTimes(1);

    // Rejecting share promise must not throw unhandled rejection or leave sharingChecklist stuck true
    firstShare.reject(new Error('native share crashed'));
    await flushMicrotasks();
    tree = driver.flush();
    expect(collectStrings(tree)).toContain(t('meetings.openActions.shareUnavailable'));

    // Lock is released so a retry succeeds
    shareMock.copyOrShareQuoteText.mockResolvedValueOnce('shared');
    const retryBtn = findButtons(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.openActions.shareButton'),
    )[0];
    expect(retryBtn?.props['busy']).toBe(false);
    press(retryBtn);
    await flushMicrotasks();
    tree = driver.flush();
    expect(shareMock.copyOrShareQuoteText).toHaveBeenCalledTimes(2);
    expect(collectStrings(tree)).toContain(t('meetings.openActions.shareShared'));
  });

  it('prevents stacked dismiss Alert.alert dialogs and checks full isSameTenantSessionEpoch on destructive confirm', async () => {
    const row = makeRow();
    const tree = driver.render(makeProps());
    const onDismiss = getRowCardProps(tree, ITEM_1)['onDismiss'] as (r: OpenActionItemRow) => void;

    // Double-tap before user dismisses first dialog only opens one Alert
    onDismiss(row);
    onDismiss(row);
    expect(alertMock).toHaveBeenCalledTimes(1);

    // Cancel releases dismissAlertOpenRef
    const firstButtons = alertMock.mock.calls[0]![2] as AlertButtonSpec[];
    firstButtons.find((b) => b.style === 'cancel')?.onPress?.();

    // Next tap opens second Alert; Android hardware back (onDismiss) releases lock too
    onDismiss(row);
    expect(alertMock).toHaveBeenCalledTimes(2);
    const secondOptions = alertMock.mock.calls[1]![3] as AlertOptionsSpec;
    secondOptions.onDismiss?.();

    // Third Alert: session user binding changes while epoch stays 1; Confirm must NOT execute dismiss
    onDismiss(row);
    expect(alertMock).toHaveBeenCalledTimes(3);
    runtimeHarness.boundUserId = USER_2;
    const thirdButtons = alertMock.mock.calls[2]![2] as AlertButtonSpec[];
    thirdButtons.find((b) => b.style === 'destructive')?.onPress?.();
    await flushMicrotasks();
    expect(actionsMock.dismissMeetingActionItem).not.toHaveBeenCalled();
  });

  it('guards handleRefresh against revoked state, concurrent isFetching, and same-frame double-taps', async () => {
    // 1. Revoked state (module-disabled and auth/forbidden) blocks RefreshControl onRefresh
    for (const reason of ['module-disabled', 'auth'] as const) {
      resetHarness();
      driver = createDriver();
      queryHarness.queryState = makeInfiniteQueryState({
        isError: true,
        error: makeQueryError(reason),
      });
      const revokedTree = driver.render(makeProps());
      (getFlatListProps(revokedTree).refreshControl.props['onRefresh'] as () => void)();
      expect(currentQueryState().refetch).not.toHaveBeenCalled();
      driver.unmount();
    }

    // 2. Active isFetching blocks refresh
    resetHarness();
    driver = createDriver();
    queryHarness.queryState = makeInfiniteQueryState({ isFetching: true });
    let tree = driver.render(makeProps());
    (getFlatListProps(tree).refreshControl.props['onRefresh'] as () => void)();
    expect(currentQueryState().refetch).not.toHaveBeenCalled();

    // 3. Same-frame double-tap on Refresh invokes refetch only once while in flight
    resetHarness();
    driver = createDriver();
    const refetchDef = createDeferred<{ isSuccess: boolean }>();
    const refetchFn = vi.fn(() => refetchDef.promise);
    queryHarness.queryState = makeInfiniteQueryState({ refetch: refetchFn });
    tree = driver.render(makeProps());
    const refreshBtn = findButtons(tree, stubComponents.SecondaryButton, t('meetings.refresh'))[0];
    press(refreshBtn);
    press(refreshBtn);
    expect(refetchFn).toHaveBeenCalledTimes(1);

    refetchDef.resolve({ isSuccess: true });
    await flushMicrotasks();
    press(refreshBtn);
    expect(refetchFn).toHaveBeenCalledTimes(2);
  });

  it('fences debounced search timer callback on unmount, scope switch, and cache epoch bump', () => {
    vi.useFakeTimers();

    // Normal search commits after debounce delay
    let tree = driver.render(makeProps());
    const input = findElementsByType(tree, stubComponents.TextInput)[0]!;
    (input.props['onChangeText'] as (v: string) => void)('báo giá');
    vi.advanceTimersByTime(MEETING_SEARCH_DEBOUNCE_MS);
    tree = driver.flush();
    expect(queryHarness.registeredQuery?.queryKey[7]).toBe('báo giá');

    // Epoch bump before debounce fires fences the timer callback
    const input2 = findElementsByType(tree, stubComponents.TextInput)[0]!;
    (input2.props['onChangeText'] as (v: string) => void)('hợp đồng');
    runtimeHarness.epoch = 99;
    vi.advanceTimersByTime(MEETING_SEARCH_DEBOUNCE_MS);
    tree = driver.flush();
    expect(queryHarness.registeredQuery?.queryKey[7]).toBe('báo giá');

    // Scope change (org switch) before debounce fires fences and cancels the timer
    const treeOrgA = driver.render(makeProps({ orgSlug: ORG_A }));
    const inputOrgA = findElementsByType(treeOrgA, stubComponents.TextInput)[0]!;
    (inputOrgA.props['onChangeText'] as (v: string) => void)('thu nợ');
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    const treeOrgB = driver.render(makeProps({ orgSlug: ORG_B }));
    vi.advanceTimersByTime(MEETING_SEARCH_DEBOUNCE_MS);
    driver.flush();
    expect(queryHarness.registeredQuery?.queryKey[7]).toBe('');
    expect(findElementsByType(treeOrgB, stubComponents.TextInput)[0]!.props['value']).toBe('');

    // Unmount before debounce fires fences the timer callback
    const input3 = findElementsByType(driver.flush(), stubComponents.TextInput)[0]!;
    (input3.props['onChangeText'] as (v: string) => void)('kế toán');
    driver.unmount();
    vi.advanceTimersByTime(MEETING_SEARCH_DEBOUNCE_MS);
    expect(queryHarness.registeredQuery?.queryKey[7]).toBe('');
  });

  it('preserves SPDX header, Vy-only Q&A guardrail, single pickOpenActionsFocus call, and zero em dashes', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'OpenActionsView.tsx'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/\u2014/);
    expect(src).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)\b/u);
    expect(src).not.toContain('@ludy/kernel-contract');
    expect(src.match(/pickOpenActionsFocus\(/g)?.length ?? 0).toBe(1);
    expect(src).toContain('onScopeRevoked?.(outcome.reason)');
  });
});
