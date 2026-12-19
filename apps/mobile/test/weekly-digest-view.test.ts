// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral tests for the hardened mobile WeeklyDigestView (#10504):
// 1. Fail-closed user binding: an unbound session or a null userId disables the digest reads and
//    the query functions refuse to call the kernel.
// 2. onKernelError of the facts read is fenced by the start epoch, so a late error from a prior
//    session never reaches session.reportKernelError.
// 3. Synchronous single-flight locks on the metered Vy recap and on Share.
// 4. A revoked status read (auth / module-disabled) is never shadowed by a transient facts error.
// 5. Transient offline (not read-only) and Vy status errors keep a working Retry button.
// 6. Turning AI off or a session change wipes the Vy recap, so Share never carries it.

import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import {
  digestPageFactsKey,
  type DigestAnswer,
  type DigestFacts,
  type DigestStatus,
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

interface MockQueryState<T> {
  data: T | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: MockQueryError | null;
  refetch: ReturnType<typeof vi.fn>;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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
    emitSessionChange() {
      for (const listener of Array.from(listeners)) listener();
    },
  };
});

const queryHarness = vi.hoisted(() => ({
  removeQueries: vi.fn(),
  registeredFacts: null as RegisteredQuery | null,
  registeredStatus: null as RegisteredQuery | null,
  factsState: null as unknown,
  statusState: null as unknown,
}));

const actionsMock = vi.hoisted(() => ({
  loadWeeklyDigestFacts: vi.fn(),
  loadWeeklyDigestStatus: vi.fn(),
  runWeeklyDigestRecap: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const make = () => (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator: make(),
    Pressable: make(),
    RefreshControl: make(),
    ScrollView: make(),
    Text: make(),
    View: make(),
    Badge: make(),
    Banner: make(),
    Body: make(),
    ChoiceChip: make(),
    PrimaryButton: make(),
    SecondaryButton: make(),
    SectionHeading: make(),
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
      removeQueries: queryHarness.removeQueries,
    }),
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const record: RegisteredQuery = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      if (options.queryKey[1] === 'digest-status') {
        queryHarness.registeredStatus = record;
        return queryHarness.statusState;
      }
      queryHarness.registeredFacts = record;
      return queryHarness.factsState;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Pressable: stubComponents.Pressable,
  RefreshControl: stubComponents.RefreshControl,
  ScrollView: stubComponents.ScrollView,
  Share: { share: vi.fn(async () => ({ action: 'sharedAction' })) },
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  return {
    clientFor: (serverUrl: string) => ({ serverUrl }),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      clearScope: (scope: unknown) => runtimeHarness.clearScope(scope),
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
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadWeeklyDigestFacts: (...args: unknown[]) => actionsMock.loadWeeklyDigestFacts(...args),
  loadWeeklyDigestStatus: (...args: unknown[]) => actionsMock.loadWeeklyDigestStatus(...args),
  runWeeklyDigestRecap: (...args: unknown[]) => actionsMock.runWeeklyDigestRecap(...args),
}));

const { WeeklyDigestView, isDigestBoundUser, pickDigestRevocationError } = await import(
  '../src/screens/meetings/WeeklyDigestView.tsx'
);

type ViewProps = Parameters<typeof WeeklyDigestView>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';

function makeFacts(): DigestFacts {
  return {
    days: 7,
    meetings: [
      {
        meetingId: MEETING_1,
        title: 'Họp chốt kế hoạch quý 1',
        startedAt: '2026-12-17T18:30:00.000Z',
        decisions: ['Chốt gói dịch vụ SME 499.000 đ/tháng'],
        items: [
          {
            id: ITEM_1,
            title: 'Gửi hợp đồng mẫu cho khách',
            who: 'Minh',
            whoUserId: USER_1,
            assigneeSeat: 'Kinh doanh',
            when: 'Thứ 6',
            whenDate: '2026-12-19',
            due: '2026-12-18T17:00:00.000Z',
            assigned: true,
            taskStatus: 'in_progress',
          },
        ],
      },
    ],
    cut: false,
    empty: false,
  } as DigestFacts;
}

const ENABLED_STATUS = { enabled: true, reason: null, estimate: null } as unknown as DigestStatus;

function makeRecap(facts: DigestFacts): DigestAnswer {
  return {
    state: 'written',
    errorCode: null,
    sentences: [{ text: 'Đội đã chốt giá gói SME.', facts: [1] }],
    dropped: 0,
    lines: 2,
    factsKey: digestPageFactsKey(facts),
  } as DigestAnswer;
}

function makeQueryError(reason: MeetingActionFailureReason): MockQueryError {
  return Object.assign(new Error(reason), { reason, retryAfterSeconds: null });
}

function makeQueryState<T>(overrides: Partial<MockQueryState<T>> = {}): MockQueryState<T> {
  return {
    data: undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ isSuccess: true })),
    ...overrides,
  };
}

function factsState(): MockQueryState<DigestFacts> {
  return queryHarness.factsState as MockQueryState<DigestFacts>;
}

function statusState(): MockQueryState<DigestStatus> {
  return queryHarness.statusState as MockQueryState<DigestStatus>;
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
    aiEnabled: true,
    isReadOnly: false,
    isActiveTab: true,
    sharePort: makeSharePort(),
    headerContent: null,
    onOpenMeeting: vi.fn(),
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
  };
  visit(node);
  return out;
}

function findButtons(node: ReactNode, component: unknown, label: string) {
  return findElementsByType(node, component).filter((el) => el.props['label'] === label);
}

function press(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') throw new Error('Expected an onPress function');
  (onPress as () => void)();
}

function createDriver() {
  let latestProps: ViewProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: ViewProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = WeeklyDigestView(props);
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
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) throw new Error('WeeklyDigestView exceeded render convergence limit');
    return tree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      if (!hookDriver.dirty || !latestProps) break;
      render(latestProps);
    }
    return latestTree;
  }

  function unmount() {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') record.cleanup();
    }
    hookDriver.effects = [];
  }

  return { render, settle, unmount, tree: () => latestTree };
}

function resetHarness() {
  hookDriver.states = [];
  hookDriver.refs = [];
  hookDriver.memos = [];
  hookDriver.effects = [];
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_A };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.clearScope.mockClear();
  queryHarness.removeQueries.mockReset();
  queryHarness.registeredFacts = null;
  queryHarness.registeredStatus = null;
  queryHarness.factsState = makeQueryState<DigestFacts>({ data: makeFacts() });
  queryHarness.statusState = makeQueryState<DigestStatus>({ data: ENABLED_STATUS });
  actionsMock.loadWeeklyDigestFacts.mockReset();
  actionsMock.loadWeeklyDigestStatus.mockReset();
  actionsMock.runWeeklyDigestRecap.mockReset();
}

describe('WeeklyDigestView hardening (#10504)', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
  });

  it('binds the user fail-closed in the pure helpers', () => {
    expect(isDigestBoundUser(USER_1, USER_1)).toBe(true);
    expect(isDigestBoundUser(null, USER_1)).toBe(false);
    expect(isDigestBoundUser(USER_1, null)).toBe(false);
    expect(isDigestBoundUser(null, null)).toBe(false);
    expect(isDigestBoundUser(USER_2, USER_1)).toBe(false);
  });

  it('prefers a revocation error from either query over a transient one', () => {
    const rate = makeQueryError('rate-limited');
    const auth = makeQueryError('auth');
    const disabled = makeQueryError('module-disabled');
    expect(pickDigestRevocationError(rate, auth)).toBe(auth);
    expect(pickDigestRevocationError(disabled, auth)).toBe(disabled);
    expect(pickDigestRevocationError(rate, null)).toBeNull();
    expect(pickDigestRevocationError(null, makeQueryError('offline'))).toBeNull();
  });

  it('disables the digest reads and refuses kernel calls when the session is unbound or userId is null', async () => {
    runtimeHarness.boundUserId = null;
    const driver = createDriver();
    driver.render(makeProps());
    expect(queryHarness.registeredFacts?.enabled).toBe(false);
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    await expect(
      queryHarness.registeredFacts?.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    await expect(
      queryHarness.registeredStatus?.queryFn({ signal: new AbortController().signal }),
    ).rejects.toThrow('stale-session');
    expect(actionsMock.loadWeeklyDigestFacts).not.toHaveBeenCalled();
    expect(actionsMock.loadWeeklyDigestStatus).not.toHaveBeenCalled();
    driver.unmount();

    resetHarness();
    const nullUser = createDriver();
    nullUser.render(makeProps({ userId: null }));
    expect(queryHarness.registeredFacts?.enabled).toBe(false);
    expect(queryHarness.registeredStatus?.enabled).toBe(false);
    nullUser.unmount();

    resetHarness();
    const bound = createDriver();
    bound.render(makeProps());
    expect(queryHarness.registeredFacts?.enabled).toBe(true);
    expect(queryHarness.registeredStatus?.enabled).toBe(true);
    bound.unmount();
  });

  it('fences onKernelError so a late error from a prior epoch never reaches the new session', async () => {
    const driver = createDriver();
    driver.render(makeProps());
    const pending = createDeferred<{ ok: true; value: DigestFacts }>();
    let deps: { onKernelError?: (err: unknown) => void } = {};
    actionsMock.loadWeeklyDigestFacts.mockImplementation((d: typeof deps) => {
      deps = d;
      return pending.promise;
    });

    const run = queryHarness.registeredFacts?.queryFn({ signal: new AbortController().signal });
    deps.onKernelError?.(new Error('same-epoch'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    runtimeHarness.epoch = 2;
    deps.onKernelError?.(new Error('late'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    pending.resolve({ ok: true, value: makeFacts() });
    await expect(run).rejects.toThrow('stale-session');
    driver.unmount();
  });

  it('runs the metered Vy recap once on a rapid double tap', async () => {
    const pending = createDeferred<{ ok: true; value: DigestAnswer }>();
    actionsMock.runWeeklyDigestRecap.mockReturnValue(pending.promise);
    const driver = createDriver();
    const tree = driver.render(makeProps());
    const [submit] = findButtons(tree, stubComponents.PrimaryButton, t('meetings.digest.vySubmit'));
    press(submit);
    press(submit);
    expect(actionsMock.runWeeklyDigestRecap).toHaveBeenCalledTimes(1);

    pending.resolve({ ok: true, value: makeRecap(makeFacts()) });
    await driver.settle();
    const [again] = findButtons(driver.tree(), stubComponents.PrimaryButton, t('meetings.digest.vySubmit'));
    press(again);
    expect(actionsMock.runWeeklyDigestRecap).toHaveBeenCalledTimes(2);
    driver.unmount();
  });

  it('opens Share once on a rapid double tap', async () => {
    const pending = createDeferred<boolean>();
    const sharePort = makeSharePort({ copyText: vi.fn(() => pending.promise) });
    const driver = createDriver();
    const tree = driver.render(makeProps({ sharePort }));
    const [share] = findButtons(tree, stubComponents.SecondaryButton, t('meetings.digest.shareButton'));
    press(share);
    press(share);
    expect(sharePort.copyText).toHaveBeenCalledTimes(1);
    pending.resolve(true);
    await driver.settle();
    driver.unmount();
  });

  it('never lets a transient facts error shadow a revoked status read', () => {
    queryHarness.factsState = makeQueryState<DigestFacts>({
      isError: true,
      error: makeQueryError('rate-limited'),
    });
    queryHarness.statusState = makeQueryState<DigestStatus>({
      isError: true,
      error: makeQueryError('auth'),
    });
    const props = makeProps();
    const driver = createDriver();
    driver.render(props);
    expect(props.onScopeRevoked).toHaveBeenCalledWith('auth');
    expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(1);
    expect(queryHarness.removeQueries).toHaveBeenCalledTimes(1);
    driver.unmount();
  });

  it('keeps a Retry button for a transient offline facts error unless the view is read-only', () => {
    queryHarness.factsState = makeQueryState<DigestFacts>({
      isError: true,
      error: makeQueryError('offline'),
    });
    const driver = createDriver();
    const tree = driver.render(makeProps());
    const [retry] = findButtons(tree, stubComponents.SecondaryButton, t('meetings.digest.retry'));
    press(retry);
    expect(factsState().refetch).toHaveBeenCalledTimes(1);
    driver.unmount();

    resetHarness();
    const readOnly = createDriver();
    const roTree = readOnly.render(makeProps({ isReadOnly: true }));
    expect(findButtons(roTree, stubComponents.SecondaryButton, t('meetings.digest.retry'))).toHaveLength(0);
    readOnly.unmount();
  });

  it('offers Retry on a transient Vy status error', () => {
    queryHarness.statusState = makeQueryState<DigestStatus>({
      isError: true,
      error: makeQueryError('rate-limited'),
    });
    const driver = createDriver();
    const tree = driver.render(makeProps());
    const [retry] = findButtons(tree, stubComponents.SecondaryButton, t('meetings.digest.retry'));
    press(retry);
    expect(statusState().refetch).toHaveBeenCalledTimes(1);
    driver.unmount();
  });

  it('wipes the Vy recap when AI is turned off so Share carries only the deterministic digest', async () => {
    const facts = makeFacts();
    actionsMock.runWeeklyDigestRecap.mockResolvedValue({ ok: true, value: makeRecap(facts) });
    const sharePort = makeSharePort();
    const driver = createDriver();
    const tree = driver.render(makeProps({ sharePort }));
    press(findButtons(tree, stubComponents.PrimaryButton, t('meetings.digest.vySubmit'))[0]);
    await driver.settle();
    expect(findButtons(driver.tree(), stubComponents.SecondaryButton, t('meetings.digest.vyClear'))).toHaveLength(1);

    const offTree = driver.render(makeProps({ sharePort, aiEnabled: false }));
    press(findButtons(offTree, stubComponents.SecondaryButton, t('meetings.digest.shareButton'))[0]);
    await driver.settle();
    expect(sharePort.copyText).toHaveBeenCalledTimes(1);
    const shared = (sharePort.copyText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(shared).toContain('Chốt gói dịch vụ SME');
    expect(shared).not.toContain('Đội đã chốt giá gói SME.');
    driver.unmount();
  });

  it('wipes the Vy recap when the session switches to another user', async () => {
    actionsMock.runWeeklyDigestRecap.mockResolvedValue({ ok: true, value: makeRecap(makeFacts()) });
    const props = makeProps();
    const driver = createDriver();
    const tree = driver.render(props);
    press(findButtons(tree, stubComponents.PrimaryButton, t('meetings.digest.vySubmit'))[0]);
    await driver.settle();
    expect(findButtons(driver.tree(), stubComponents.SecondaryButton, t('meetings.digest.vyClear'))).toHaveLength(1);

    runtimeHarness.boundUserId = USER_2;
    runtimeHarness.emitSessionChange();
    const after = driver.render(props);
    expect(findButtons(after, stubComponents.SecondaryButton, t('meetings.digest.vyClear'))).toHaveLength(0);
    driver.unmount();
  });
});
