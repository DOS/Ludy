// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral tests for the mobile Decision Register sub-tab (DecisionsView, #10438, Refs #9658):
// 1. Fail-closed user binding: an unbound or mismatched session never fires meetings.decisions.list.
// 2. onKernelError is fenced by the abort signal and the tenant/session epoch.
// 3. Stale-session rejections show no fatal banner; an epoch bump wipes search and filters and
//    cancels the pending debounce; revocation cleanup only runs for the active epoch and scope.
// 4. A transient offline fetch failure keeps search, filters and Retry; read-only mode hides them.
// 5. Pull-to-refresh, Retry and load-more are locked while a read is in flight.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type { DecisionRegister } from '../src/screens/meetings/model.ts';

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

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
  stale?: boolean;
};

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { pageParam: number; signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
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
  memos: [] as Array<MemoRecord | undefined>,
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
    clearScope: vi.fn(async () => undefined),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) listener();
    },
  };
});

const queryClientMock = vi.hoisted(() => ({
  removeQueries: vi.fn(),
}));

const queryHarness = vi.hoisted(() => ({
  registered: null as RegisteredQuery | null,
  state: {
    data: undefined as unknown,
    isPending: false,
    isFetching: false,
    isFetchingNextPage: false,
    isError: false,
    error: null as unknown,
    hasNextPage: false,
    refetch: (() => Promise.resolve()) as unknown,
    fetchNextPage: (() => Promise.resolve()) as unknown,
  },
}));

const actionsMock = vi.hoisted(() => ({
  loadDecisionRegister: (() => undefined) as unknown as (...args: unknown[]) => unknown,
}));

const stubs = vi.hoisted(() => {
  const make = () => (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator: make(),
    FlatList: make(),
    Pressable: make(),
    RefreshControl: make(),
    Text: make(),
    TextInput: make(),
    View: make(),
    Badge: make(),
    Banner: make(),
    Body: make(),
    ChoiceChip: make(),
    SecondaryButton: make(),
    SectionHeading: make(),
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useMemo = (<T,>(factory: () => T, deps: readonly unknown[] | undefined) => {
    const idx = hookDriver.memoCursor++;
    const existing = hookDriver.memos[idx];
    if (!existing || depsChanged(existing.deps, deps)) {
      const value = factory();
      hookDriver.memos[idx] = { deps, value };
      return value;
    }
    return existing.value as T;
  }) as typeof actual.useMemo;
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
      if (idx >= hookDriver.refs.length) hookDriver.refs.push({ current: initialValue });
      return hookDriver.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useMemo,
    useCallback: (<T,>(fn: T, deps: readonly unknown[]) =>
      useMemo(() => fn, deps)) as typeof actual.useCallback,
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
    useQueryClient: () => queryClientMock,
    useInfiniteQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: RegisteredQuery['queryFn'];
      enabled?: boolean;
    }) => {
      queryHarness.registered = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      };
      return queryHarness.state;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubs.ActivityIndicator,
  FlatList: stubs.FlatList,
  Pressable: stubs.Pressable,
  RefreshControl: stubs.RefreshControl,
  Text: stubs.Text,
  TextInput: stubs.TextInput,
  View: stubs.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  return {
    clientFor: (serverUrl: string) => ({ serverUrl }),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      clearScope: (params: unknown) => runtimeHarness.clearScope(params),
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
  Badge: stubs.Badge,
  Banner: stubs.Banner,
  Body: stubs.Body,
  ChoiceChip: stubs.ChoiceChip,
  SecondaryButton: stubs.SecondaryButton,
  SectionHeading: stubs.SectionHeading,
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
    warning: '#d97706',
    warningBg: '#fef3c7',
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadDecisionRegister: (...args: unknown[]) => actionsMock.loadDecisionRegister(...args),
}));

const { DecisionsView } = await import('../src/screens/meetings/DecisionsView.tsx');

type ViewProps = Parameters<typeof DecisionsView>[0];

const t = createTranslator('vi');
const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const SCOPE_A = `${SERVER}:${ORG_A}:${USER_1}`;

function makePage(overrides: Partial<Record<string, unknown>> = {}): DecisionRegister {
  return {
    rows: [
      {
        meetingId: '00000000-0000-4000-8000-000000000201',
        meetingTitle: 'Họp giao ban',
        heldAt: '2026-12-18T02:00:00.000Z',
        seriesId: null,
        position: 0,
        text: 'Chốt gói triển khai chuẩn cho quý 1.',
      },
    ],
    hasMore: false,
    capped: false,
    series: [{ seriesId: '00000000-0000-4000-8000-000000000301', title: 'Giao ban tuần' }],
    dealOptions: [],
    projectOptions: [],
    ...overrides,
  } as unknown as DecisionRegister;
}

function makeError(
  reason: MeetingActionFailureReason,
  extra: Partial<MockQueryError> = {},
): MockQueryError {
  return Object.assign(new Error(reason), { reason, retryAfterSeconds: null, ...extra });
}

function makeProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    locale: 'vi',
    isReadOnly: false,
    isActiveTab: true,
    headerContent: null,
    onOpenMeeting: vi.fn(),
    onScopeRevoked: vi.fn(),
    ...overrides,
  };
}

function findByType(node: ReactNode, component: unknown): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (!isValidElement(cur)) return;
    if (cur.type === component) out.push(cur as ReactElement<Record<string, unknown>>);
    for (const value of Object.values(cur.props as Record<string, unknown>)) visit(value);
  };
  visit(node);
  return out;
}

function findButton(node: ReactNode, label: string) {
  return findByType(node, stubs.SecondaryButton).find((el) => el.props['label'] === label);
}

function bodyTexts(node: ReactNode): string[] {
  return findByType(node, stubs.Body)
    .map((el) => el.props['children'])
    .filter((c): c is string => typeof c === 'string');
}

function typeText(node: ReactNode, value: string): void {
  const input = findByType(node, stubs.TextInput)[0];
  const handler = input?.props['onChangeText'];
  if (typeof handler !== 'function') throw new Error('Expected TextInput.onChangeText');
  (handler as (v: string) => void)(value);
}

function press(el: ReactElement<Record<string, unknown>> | undefined, prop = 'onPress'): void {
  if (!el) throw new Error('Expected element');
  const handler = el.props[prop];
  if (typeof handler !== 'function') throw new Error(`Expected ${prop}`);
  (handler as () => void)();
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
    const tree = DecisionsView(props);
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
    if (safety >= 25) throw new Error('DecisionsView exceeded render convergence limit');
    return tree;
  }

  function rerender(): ReactNode {
    if (!latestProps) throw new Error('render first');
    return render(latestProps);
  }

  function unmount() {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') record.cleanup();
    }
    hookDriver.effects = [];
  }

  return { render, rerender, unmount, tree: () => latestTree };
}

function setQueryState(patch: Partial<typeof queryHarness.state>) {
  Object.assign(queryHarness.state, patch);
}

function setQueryError(error: MockQueryError | null) {
  setQueryState({ isError: error !== null, error });
}

function registered(): RegisteredQuery {
  if (!queryHarness.registered) throw new Error('query not registered');
  return queryHarness.registered;
}

let driver: ReturnType<typeof createDriver>;

beforeEach(() => {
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
  runtimeHarness.clearScope.mockReset();
  runtimeHarness.clearScope.mockResolvedValue(undefined);
  queryClientMock.removeQueries.mockReset();
  queryHarness.registered = null;
  queryHarness.state = {
    data: { pages: [makePage()], pageParams: [0] },
    isPending: false,
    isFetching: false,
    isFetchingNextPage: false,
    isError: false,
    error: null,
    hasNextPage: false,
    refetch: vi.fn(async () => undefined),
    fetchNextPage: vi.fn(async () => undefined),
  };
  actionsMock.loadDecisionRegister = vi.fn(async () => ({ ok: true, value: makePage() }));
  driver = createDriver();
});

afterEach(() => {
  driver.unmount();
  vi.useRealTimers();
});

describe('DecisionsView fail-closed user binding', () => {
  it('disables the query when userId is null', () => {
    driver.render(makeProps({ userId: null }));
    expect(registered().enabled).toBe(false);
  });

  it('enables the query for a bound active member', () => {
    driver.render(makeProps());
    expect(registered().enabled).toBe(true);
  });

  it('never calls meetings.decisions.list when the session has no bound user', async () => {
    runtimeHarness.boundUserId = null;
    driver.render(makeProps());
    const err = (await registered()
      .queryFn({ pageParam: 0, signal: new AbortController().signal })
      .catch((e: unknown) => e)) as MockQueryError;
    expect(err.stale).toBe(true);
    expect(actionsMock.loadDecisionRegister).not.toHaveBeenCalled();
  });

  it('never calls meetings.decisions.list when the bound user differs', async () => {
    runtimeHarness.boundUserId = USER_2;
    driver.render(makeProps());
    const err = (await registered()
      .queryFn({ pageParam: 0, signal: new AbortController().signal })
      .catch((e: unknown) => e)) as MockQueryError;
    expect(err.stale).toBe(true);
    expect(actionsMock.loadDecisionRegister).not.toHaveBeenCalled();
  });

  it('loads the register for the bound user and tags failures with epoch and scope', async () => {
    actionsMock.loadDecisionRegister = vi.fn(async () => ({ ok: false, reason: 'module-disabled' }));
    driver.render(makeProps());
    const err = (await registered()
      .queryFn({ pageParam: 0, signal: new AbortController().signal })
      .catch((e: unknown) => e)) as MockQueryError;
    expect(actionsMock.loadDecisionRegister).toHaveBeenCalledTimes(1);
    expect(err.reason).toBe('module-disabled');
    expect(err.epoch).toBe(1);
    expect(err.scope).toBe(SCOPE_A);
    expect(err.stale).toBeUndefined();
  });
});

describe('DecisionsView fenced onKernelError', () => {
  function captureKernelErrorHook(trigger: (report: (err: unknown) => void) => void) {
    actionsMock.loadDecisionRegister = vi.fn(async (deps: unknown) => {
      trigger((deps as { onKernelError: (err: unknown) => void }).onKernelError);
      return { ok: false, reason: 'auth' };
    });
  }

  it('reports a kernel error for the live tenant and epoch', async () => {
    captureKernelErrorHook((report) => report(new Error('401')));
    driver.render(makeProps());
    await registered()
      .queryFn({ pageParam: 0, signal: new AbortController().signal })
      .catch(() => undefined);
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
  });

  it('drops a stale 401 that arrives after the org switched', async () => {
    captureKernelErrorHook((report) => {
      runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
      report(new Error('401'));
    });
    driver.render(makeProps());
    await registered()
      .queryFn({ pageParam: 0, signal: new AbortController().signal })
      .catch(() => undefined);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });

  it('drops a kernel error after the cache epoch moved on', async () => {
    captureKernelErrorHook((report) => {
      runtimeHarness.epoch = 2;
      report(new Error('403'));
    });
    driver.render(makeProps());
    await registered()
      .queryFn({ pageParam: 0, signal: new AbortController().signal })
      .catch(() => undefined);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });

  it('drops a kernel error after the request was aborted', async () => {
    const controller = new AbortController();
    captureKernelErrorHook((report) => {
      controller.abort();
      report(new Error('401'));
    });
    driver.render(makeProps());
    await registered()
      .queryFn({ pageParam: 0, signal: controller.signal })
      .catch(() => undefined);
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();
  });
});

describe('DecisionsView stale sessions, epoch wipe and revocation', () => {
  it('re-runs a stale-only read once the session is bound to this tenant again', () => {
    const refetch = vi.fn(() => createDeferred<void>().promise);
    setQueryState({ data: undefined, refetch });
    setQueryError(makeError('refused', { stale: true }));
    runtimeHarness.boundUserId = null;
    driver.render(makeProps());
    runtimeHarness.emitSessionChange();
    expect(refetch).not.toHaveBeenCalled();

    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.emitSessionChange();
    runtimeHarness.emitSessionChange();
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('does not show the fatal error banner for a stale-session rejection', () => {
    setQueryState({ data: undefined });
    setQueryError(makeError('offline', { stale: true, reason: undefined }));
    const tree = driver.render(makeProps());
    expect(findByType(tree, stubs.Banner).some((b) => b.props['tone'] === 'danger')).toBe(false);
    expect(bodyTexts(tree)).not.toContain(t('meetings.decisions.error'));
    expect(bodyTexts(tree)).not.toContain(t('meetings.decisions.empty'));
    expect(findButton(tree, t('meetings.decisions.retry'))).toBeDefined();
  });

  it('shows the fatal error banner for a live failure', () => {
    setQueryState({ data: undefined });
    setQueryError(makeError('refused', { epoch: 1, scope: SCOPE_A }));
    const tree = driver.render(makeProps());
    expect(findByType(tree, stubs.Banner).some((b) => b.props['tone'] === 'danger')).toBe(true);
    expect(bodyTexts(tree)).toContain(t('meetings.decisions.error'));
  });

  it('wipes search text, filters and the pending debounce when the cache epoch bumps', () => {
    vi.useFakeTimers();
    let tree = driver.render(makeProps());
    typeText(tree, 'ngân sách');
    tree = driver.rerender();
    const seriesChip = findByType(tree, stubs.ChoiceChip).find(
      (el) => el.props['label'] === 'Giao ban tuần',
    );
    press(seriesChip);
    tree = driver.rerender();
    expect(findByType(tree, stubs.TextInput)[0]?.props['value']).toBe('ngân sách');
    expect(registered().queryKey[6]).toBe('00000000-0000-4000-8000-000000000301');

    // Same (server, org, user) scope, but a re-sign-in bumped the cache epoch.
    runtimeHarness.epoch = 2;
    runtimeHarness.emitSessionChange();
    tree = driver.rerender();
    vi.advanceTimersByTime(5_000);
    tree = driver.rerender();

    expect(findByType(tree, stubs.TextInput)[0]?.props['value']).toBe('');
    expect(registered().queryKey[5]).toBe('');
    expect(registered().queryKey[6]).toBe('');
  });

  it('keeps search state on an unrelated session event in the same epoch and tenant', () => {
    let tree = driver.render(makeProps());
    typeText(tree, 'hợp đồng');
    driver.rerender();
    runtimeHarness.emitSessionChange();
    tree = driver.rerender();
    expect(findByType(tree, stubs.TextInput)[0]?.props['value']).toBe('hợp đồng');
  });

  it('wipes search state when the session moves to another org', () => {
    let tree = driver.render(makeProps());
    typeText(tree, 'hợp đồng');
    driver.rerender();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    runtimeHarness.emitSessionChange();
    tree = driver.rerender();
    expect(findByType(tree, stubs.TextInput)[0]?.props['value']).toBe('');
  });

  it('runs revocation cleanup for a failure from the active epoch and scope', () => {
    const onScopeRevoked = vi.fn();
    setQueryError(makeError('module-disabled', { epoch: 1, scope: SCOPE_A }));
    driver.render(makeProps({ onScopeRevoked }));
    expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(1);
    expect(queryClientMock.removeQueries).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledWith('module-disabled');
  });

  it('ignores a revocation from an older epoch', () => {
    const onScopeRevoked = vi.fn();
    runtimeHarness.epoch = 3;
    setQueryError(makeError('auth', { epoch: 2, scope: SCOPE_A }));
    driver.render(makeProps({ onScopeRevoked }));
    expect(runtimeHarness.clearScope).not.toHaveBeenCalled();
    expect(queryClientMock.removeQueries).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();
  });

  it('ignores a revocation from another scope', () => {
    const onScopeRevoked = vi.fn();
    setQueryError(makeError('auth', { epoch: 1, scope: `${SERVER}:${ORG_B}:${USER_1}` }));
    driver.render(makeProps({ onScopeRevoked }));
    expect(runtimeHarness.clearScope).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();
  });

  it('ignores a stale-session error even with a revocation reason', () => {
    const onScopeRevoked = vi.fn();
    setQueryError(makeError('auth', { epoch: 1, scope: SCOPE_A, stale: true }));
    driver.render(makeProps({ onScopeRevoked }));
    expect(onScopeRevoked).not.toHaveBeenCalled();
  });
});

describe('DecisionsView transient offline vs read-only mode', () => {
  it('keeps search, filters and Retry on a transient offline failure', () => {
    setQueryError(makeError('offline', { epoch: 1, scope: SCOPE_A }));
    const tree = driver.render(makeProps());
    expect(findByType(tree, stubs.TextInput)).toHaveLength(1);
    expect(findByType(tree, stubs.ChoiceChip).length).toBeGreaterThan(0);
    expect(findButton(tree, t('meetings.decisions.retry'))).toBeDefined();
    expect(bodyTexts(tree)).toContain(t('meetings.decisions.offline'));
  });

  it('hides search and Retry in offline read-only mode', () => {
    const tree = driver.render(makeProps({ isReadOnly: true }));
    expect(registered().enabled).toBe(false);
    expect(findByType(tree, stubs.TextInput)).toHaveLength(0);
    expect(findButton(tree, t('meetings.decisions.retry'))).toBeUndefined();
    expect(bodyTexts(tree)).toContain(t('meetings.decisions.offline'));
  });
});

describe('DecisionsView in-flight locks', () => {
  it('fires one Retry refetch for a double tap and unlocks when it settles', async () => {
    const pending = createDeferred<void>();
    const refetch = vi.fn(() => pending.promise);
    setQueryState({ refetch });
    setQueryError(makeError('refused', { epoch: 1, scope: SCOPE_A }));
    const tree = driver.render(makeProps());
    const retry = findButton(tree, t('meetings.decisions.retry'));
    press(retry);
    press(retry);
    expect(refetch).toHaveBeenCalledTimes(1);
    pending.resolve();
    await pending.promise;
    await Promise.resolve();
    press(findButton(driver.rerender(), t('meetings.decisions.retry')));
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('skips Retry while a fetch is already running', () => {
    const refetch = vi.fn(async () => undefined);
    setQueryState({ refetch, isFetching: true });
    setQueryError(makeError('refused', { epoch: 1, scope: SCOPE_A }));
    const tree = driver.render(makeProps());
    press(findButton(tree, t('meetings.decisions.retry')));
    expect(refetch).not.toHaveBeenCalled();
  });

  it('fires one pull-to-refresh read for repeated gestures', () => {
    const refetch = vi.fn(() => createDeferred<void>().promise);
    setQueryState({ refetch });
    const tree = driver.render(makeProps());
    const control = findByType(tree, stubs.RefreshControl)[0];
    press(control, 'onRefresh');
    press(control, 'onRefresh');
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('fires one load-more read for a double tap and none while paging', () => {
    const fetchNextPage = vi.fn(() => createDeferred<void>().promise);
    setQueryState({ fetchNextPage, hasNextPage: true });
    let tree = driver.render(makeProps());
    const loadMore = findButton(tree, t('meetings.decisions.loadMore'));
    press(loadMore);
    press(loadMore);
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    driver.unmount();
    hookDriver.states = [];
    hookDriver.refs = [];
    hookDriver.memos = [];
    const fresh = vi.fn(async () => undefined);
    setQueryState({ fetchNextPage: fresh, isFetchingNextPage: true });
    tree = driver.render(makeProps());
    press(findButton(tree, t('meetings.decisions.loadingMore')));
    expect(fresh).not.toHaveBeenCalled();
  });
});

describe('DecisionsView source guardrails', () => {
  const text = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/DecisionsView.tsx'), 'utf8');

  it('keeps the license line, no dashes and no forbidden imports or coworker chat', () => {
    expect(text.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(text).not.toMatch(/[\u2014\u2013]/);
    expect(text).not.toMatch(/@ludy\/kernel-contract/);
    expect(text).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(text).not.toMatch(/\bHỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    expect(text).toMatch(/isSameTenantSessionEpoch/);
    expect(text).toMatch(/minHeight:\s*48/);
  });

  it('has no permissive null-bound session check left', () => {
    expect(text).not.toMatch(/bound === null \|\|/);
  });
});
