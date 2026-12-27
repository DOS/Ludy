// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for Mobile DecisionsView (#11677, Wave 111):
// 1. Strict trimmed userId & render-time session binding (isSameTenantSessionEpoch, enabled, fenced onKernelError).
// 2. Scope/epoch stale-query purge (keeping current scope intact) & complete revocation purge without preserving decisionsQueryKey.
// 3. Stale-session error tagging & danger/revocation suppression, plus finite positive retryAfterSeconds clamping.
// 4. Synchronous in-flight locks for Retry, pull-to-refresh, Load more, and trimmed/bound onOpenMeeting.
// 5. Hermes-safe Unicode hygiene across rows/chips/a11y, safe date formatting, alert live regions, and Slice 3n invariants.

import type { InfiniteData } from '@tanstack/react-query';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator } from '../src/i18n.ts';
import type { MeetingActionFailureReason } from '../src/screens/meetings/actions.ts';
import type { DecisionRegister, DecisionRegisterRow } from '../src/screens/meetings/model.ts';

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

type MockQueryError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: true;
  epoch?: number;
  scope?: string;
};

interface RegisteredInfiniteQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { pageParam: number; signal: AbortSignal }) => Promise<DecisionRegister>;
  enabled: boolean;
  refetchOnWindowFocus?: boolean;
}

interface MockInfiniteQueryState {
  data: InfiniteData<DecisionRegister> | undefined;
  isPending: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isError: boolean;
  error: MockQueryError | null;
  hasNextPage: boolean;
  refetch: ReturnType<typeof vi.fn>;
  fetchNextPage: ReturnType<typeof vi.fn>;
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
  inTargetComponent: false,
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
    clearScope: vi.fn(async (_scope: { serverUrl: string; orgSlug: string; userId?: string | null }) => {
      runtimeHarness.epoch += 1;
    }),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) listener();
    },
  };
});

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  registered: null as RegisteredInfiniteQuery | null,
  state: null as unknown as MockInfiniteQueryState,
}));

const actionsMock = vi.hoisted(() => ({
  loadDecisionRegister: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const make = (name: string) => {
    const fn = (_props: Record<string, unknown>): ReactNode => null;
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
    SecondaryButton: make('SecondaryButton'),
    SectionHeading: make('SectionHeading'),
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    memo: (<T,>(component: T): T => component) as unknown as typeof actual.memo,
    useState: (<S,>(initialState?: S | (() => S)) => {
      if (!hookDriver.inTargetComponent) {
        const value =
          typeof initialState === 'function' ? (initialState as () => S)() : (initialState as S);
        return [value, () => undefined] as const;
      }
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
      if (!hookDriver.inTargetComponent) {
        return { current: initialValue } as { current: T };
      }
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as unknown as typeof actual.useRef,
    useMemo: (<T,>(factory: () => T, deps: readonly unknown[] | undefined) => {
      if (!hookDriver.inTargetComponent) {
        return factory();
      }
      const idx = hookDriver.memoCursor++;
      const existing = hookDriver.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookDriver.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    }) as typeof actual.useMemo,
    useCallback: (<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
      if (!hookDriver.inTargetComponent) {
        return fn;
      }
      const idx = hookDriver.callbackCursor++;
      const existing = hookDriver.callbacks[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.callbacks[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
    }) as unknown as typeof actual.useCallback,
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      if (!hookDriver.inTargetComponent) return;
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
    useQueryClient: () => queryHarness.qc,
    useInfiniteQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { pageParam: number; signal: AbortSignal }) => Promise<DecisionRegister>;
      enabled?: boolean;
      refetchOnWindowFocus?: boolean;
    }) => {
      queryHarness.registered = {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
        refetchOnWindowFocus: options.refetchOnWindowFocus,
      };
      return queryHarness.state;
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  FlatList: stubComponents.FlatList,
  Pressable: stubComponents.Pressable,
  RefreshControl: stubComponents.RefreshControl,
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
      clearScope: (scope: { serverUrl: string; orgSlug: string; userId?: string | null }) =>
        runtimeHarness.clearScope(scope),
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
    warning: '#d97706',
    warningBg: '#fef3c7',
    danger: '#dc2626',
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadDecisionRegister: (...args: unknown[]) => actionsMock.loadDecisionRegister(...args),
}));

const {
  DecisionsView,
  buildDecisionFilterOptions,
  capDecisionSearchInput,
  clampDecisionsRetryAfterSeconds,
  decisionRowKey,
  formatDecisionDate,
  isDecisionsBoundUser,
  isStaleDecisionsSessionError,
} = await import('../src/screens/meetings/DecisionsView.tsx');

type ViewProps = Parameters<typeof DecisionsView>[0];

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const SERIES_1 = '00000000-0000-4000-8000-000000000301';
const DEAL_1 = '00000000-0000-4000-8000-000000000401';
const PROJECT_1 = '00000000-0000-4000-8000-000000000501';

function makeDecisionRow(overrides: Partial<DecisionRegisterRow> = {}): DecisionRegisterRow {
  return {
    meetingId: MEETING_1,
    meetingTitle: 'Họp chốt giá Q4',
    heldAt: '2026-12-16T09:00:00.000Z',
    heldOn: '2026-12-16',
    seriesId: SERIES_1,
    position: 1,
    text: 'Chốt chiết khấu 10% cho gói năm.',
    ...overrides,
  };
}

function makeDecisionPage(overrides: Partial<DecisionRegister> = {}): DecisionRegister {
  return {
    rows: [makeDecisionRow()],
    hasMore: false,
    series: [{ seriesId: SERIES_1, title: 'Chuỗi kinh doanh Q4', meetings: 3 }],
    rowSeries: [],
    deals: [DEAL_1],
    projects: [PROJECT_1],
    dealOptions: [{ id: DEAL_1, name: 'Gói Enterprise (ACME)' }],
    projectOptions: [{ id: PROJECT_1, name: 'Triển khai ERP' }],
    ...overrides,
  };
}

function makeInfiniteData(pages: DecisionRegister[]): InfiniteData<DecisionRegister> {
  return {
    pages,
    pageParams: pages.map((_p, idx) => idx * 25),
  };
}

function makeQueryError(
  reason: MeetingActionFailureReason,
  extra: {
    retryAfterSeconds?: number | null;
    epoch?: number;
    scope?: string;
  } = {},
): MockQueryError {
  return Object.assign(new Error(reason), {
    reason,
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
    ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}),
    ...(extra.scope !== undefined ? { scope: extra.scope } : {}),
  });
}

function makeStaleQueryError(epoch = 1, scope = `${SERVER}\0${ORG_A}\0${USER_1}`): MockQueryError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
    epoch,
    scope,
  });
}

function makeQueryState(
  overrides: Partial<MockInfiniteQueryState> = {},
): MockInfiniteQueryState {
  return {
    data: undefined,
    isPending: false,
    isFetching: false,
    isFetchingNextPage: false,
    isError: false,
    error: null,
    hasNextPage: false,
    refetch: vi.fn(async () => ({ isSuccess: true })),
    fetchNextPage: vi.fn(async () => ({ isSuccess: true })),
    ...overrides,
  };
}

function defaultProps(overrides: Partial<ViewProps> = {}): ViewProps {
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

function resetHooks(): void {
  for (const record of hookDriver.effects) {
    if (typeof record?.cleanup === 'function') record.cleanup();
  }
  hookDriver.inTargetComponent = false;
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
}

function flushEffects(): void {
  const queue = hookDriver.pendingEffects.splice(0);
  for (const pending of queue) {
    const prev = hookDriver.effects[pending.idx];
    if (typeof prev?.cleanup === 'function') prev.cleanup();
    const cleanup = pending.effect();
    hookDriver.effects[pending.idx] = { deps: pending.deps, cleanup };
  }
}

function unmountView(): void {
  for (const record of hookDriver.effects) {
    if (typeof record?.cleanup === 'function') record.cleanup();
  }
  hookDriver.effects = [];
  hookDriver.pendingEffects = [];
}

function renderOnce(props: ViewProps): ReactElement {
  hookDriver.stateCursor = 0;
  hookDriver.refCursor = 0;
  hookDriver.memoCursor = 0;
  hookDriver.callbackCursor = 0;
  hookDriver.effectCursor = 0;
  hookDriver.dirty = false;
  hookDriver.inTargetComponent = true;
  try {
    return DecisionsView(props) as ReactElement;
  } finally {
    hookDriver.inTargetComponent = false;
  }
}

function renderView(props: ViewProps): ReactElement {
  let tree = renderOnce(props);
  flushEffects();
  for (let pass = 0; pass < 8 && hookDriver.dirty; pass += 1) {
    tree = renderOnce(props);
    flushEffects();
  }
  return tree;
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const visit = (current: unknown): void => {
    if (current === null || current === undefined || typeof current === 'boolean') return;
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (!isValidElement(current)) return;
    const el = current as ReactElement<Record<string, unknown>>;
    if (predicate(el)) results.push(el);
    const props = el.props;
    if (props.children !== undefined) visit(props.children);
    if (props.ListHeaderComponent !== undefined) visit(props.ListHeaderComponent);
    if (props.ListEmptyComponent !== undefined) visit(props.ListEmptyComponent);
    if (props.ListFooterComponent !== undefined) visit(props.ListFooterComponent);
    if (props.refreshControl !== undefined) visit(props.refreshControl);
  };
  visit(node);
  return results;
}

function collectText(node: ReactNode): string {
  const parts: string[] = [];
  const visit = (current: unknown): void => {
    if (typeof current === 'string' || typeof current === 'number') {
      parts.push(String(current));
      return;
    }
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (!isValidElement(current)) return;
    const props = (current as ReactElement<Record<string, unknown>>).props;
    if (typeof props.label === 'string') parts.push(props.label);
    if (props.children !== undefined) visit(props.children);
  };
  visit(node);
  return parts.join(' ');
}

function getFlatListProps(tree: ReactElement): Record<string, unknown> {
  const lists = findElements(tree, (el) => el.type === stubComponents.FlatList);
  expect(lists).toHaveLength(1);
  return lists[0]!.props;
}

function renderCardElement(tree: ReactElement, item: DecisionRegisterRow): ReactElement {
  const flatList = getFlatListProps(tree);
  const renderItem = flatList.renderItem as (arg: { item: DecisionRegisterRow }) => ReactElement;
  const cardEl = renderItem({ item });
  const cardFn = cardEl.type as (p: Record<string, unknown>) => ReactElement;
  return cardFn(cardEl.props as Record<string, unknown>);
}

beforeEach(() => {
  resetHooks();
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = {
    status: 'active',
    serverUrl: SERVER,
    orgSlug: ORG_A,
  };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.listeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.clearScope.mockReset();
  runtimeHarness.clearScope.mockImplementation(async () => {
    runtimeHarness.epoch += 1;
  });
  queryHarness.qc = new QueryClient();
  queryHarness.registered = null;
  queryHarness.state = makeQueryState();
  actionsMock.loadDecisionRegister.mockReset();
});

afterEach(() => {
  resetHooks();
  vi.useRealTimers();
});

describe('DecisionsView static hygiene, Hermes regex, and Slice 3n invariants (#11677)', () => {
  it('enforces SPDX, zero em/en dashes, zero Hermes-forbidden regexes, zero contract imports, and a11y pins', () => {
    const src = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/DecisionsView.tsx'), 'utf8');
    const forbiddenTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');

    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(src).not.toContain(forbiddenContract);
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(src).not.toMatch(/\bHỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    for (const token of forbiddenTokens) {
      expect(src).not.toContain(token);
    }
    expect(src).toContain("from './hermes-unicode.ts'");
    expect(src).toContain('sanitizeHermesDisplayLine');
    expect(src).toMatch(/accessibilityRole/);
    expect(src).toMatch(/accessibilityLabel/);
    expect(src).toMatch(/isSameTenantSessionEpoch/);
    expect(src).toMatch(/minHeight:\s*48/);
  });
});

describe('Req 1: Strict userId & render-time session binding + fenced onKernelError (#11677)', () => {
  it('fails closed on null, blank, whitespace, or mismatched userId in isDecisionsBoundUser', () => {
    expect(isDecisionsBoundUser(USER_1, USER_1)).toBe(true);
    expect(isDecisionsBoundUser(` ${USER_1} `, USER_1)).toBe(true);
    expect(isDecisionsBoundUser(null, USER_1)).toBe(false);
    expect(isDecisionsBoundUser(USER_1, null)).toBe(false);
    expect(isDecisionsBoundUser(null, null)).toBe(false);
    expect(isDecisionsBoundUser('', USER_1)).toBe(false);
    expect(isDecisionsBoundUser('   ', '   ')).toBe(false);
    expect(isDecisionsBoundUser(USER_1, USER_2)).toBe(false);
  });

  it('gates decisionsQuery.enabled on strict bound session, non-empty tenant, non-viewer, online, and active tab', () => {
    renderView(defaultProps());
    expect(queryHarness.registered?.enabled).toBe(true);
    expect(queryHarness.registered?.refetchOnWindowFocus).toBe(false);

    // boundUserId === null must fail closed (fixes old bound === null bypass)
    runtimeHarness.boundUserId = null;
    resetHooks();
    renderView(defaultProps());
    expect(queryHarness.registered?.enabled).toBe(false);

    // Mismatched boundUserId fails closed
    runtimeHarness.boundUserId = USER_2;
    resetHooks();
    renderView(defaultProps());
    expect(queryHarness.registered?.enabled).toBe(false);

    // Blank / whitespace userId, serverUrl, orgSlug fail closed
    runtimeHarness.boundUserId = USER_1;
    resetHooks();
    renderView(defaultProps({ userId: '   ' }));
    expect(queryHarness.registered?.enabled).toBe(false);

    resetHooks();
    renderView(defaultProps({ serverUrl: '   ' }));
    expect(queryHarness.registered?.enabled).toBe(false);

    resetHooks();
    renderView(defaultProps({ orgSlug: '   ' }));
    expect(queryHarness.registered?.enabled).toBe(false);

    // Viewer, read-only prop, inactive tab, session readOnly, or signed-out session fail closed
    resetHooks();
    renderView(defaultProps({ role: 'viewer' }));
    expect(queryHarness.registered?.enabled).toBe(false);

    resetHooks();
    renderView(defaultProps({ isReadOnly: true }));
    expect(queryHarness.registered?.enabled).toBe(false);

    resetHooks();
    renderView(defaultProps({ isActiveTab: false }));
    expect(queryHarness.registered?.enabled).toBe(false);

    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
      readOnly: true,
    };
    resetHooks();
    renderView(defaultProps());
    expect(queryHarness.registered?.enabled).toBe(false);

    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    resetHooks();
    renderView(defaultProps());
    expect(queryHarness.registered?.enabled).toBe(false);
  });

  it('reacts to session.subscribe sign-out by disabling queries and purging the active scope cache', () => {
    const keyOrgA = ['meetings', 'decisions', SERVER, ORG_A, USER_1, '', '', '', ''] as const;
    queryHarness.qc.setQueryData(keyOrgA, makeInfiniteData([makeDecisionPage()]));
    renderView(defaultProps());
    expect(queryHarness.registered?.enabled).toBe(true);
    expect(queryHarness.qc.getQueryData(keyOrgA)).toBeDefined();

    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    runtimeHarness.emitSessionChange();
    renderView(defaultProps());
    expect(queryHarness.registered?.enabled).toBe(false);
    expect(queryHarness.qc.getQueryData(keyOrgA)).toBeUndefined();
  });

  it('fences onKernelError behind !signal.aborted and same tenant/user/epoch/mount and throws tagged stale-session error on drift', async () => {
    const deferred = createDeferred<{ ok: false; reason: 'auth' }>();
    let capturedOnKernelError: ((err: unknown) => void) | undefined;
    actionsMock.loadDecisionRegister.mockImplementation(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedOnKernelError = deps.onKernelError;
        return deferred.promise;
      },
    );

    renderView(defaultProps());
    const controller = new AbortController();
    const runPromise = queryHarness.registered!.queryFn({
      pageParam: 0,
      signal: controller.signal,
    });

    // Active bound session + same epoch -> forwards kernel error
    capturedOnKernelError?.(new Error('401-live'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    // If boundUserId drops to null mid-flight -> suppresses kernel error and throws tagged stale-session
    runtimeHarness.boundUserId = null;
    capturedOnKernelError?.(new Error('401-unbound'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

    deferred.resolve({ ok: false, reason: 'auth' });
    await expect(runPromise).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
      epoch: 1,
      scope: `${SERVER}\0${ORG_A}\0${USER_1}`,
    });

    // Aborted signal suppresses kernel error even while session is active
    runtimeHarness.boundUserId = USER_1;
    const deferred2 = createDeferred<{ ok: true; value: DecisionRegister }>();
    actionsMock.loadDecisionRegister.mockImplementation(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedOnKernelError = deps.onKernelError;
        return deferred2.promise;
      },
    );
    const controller2 = new AbortController();
    const runPromise2 = queryHarness.registered!.queryFn({
      pageParam: 0,
      signal: controller2.signal,
    });
    controller2.abort();
    capturedOnKernelError?.(new Error('401-aborted'));
    expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    deferred2.resolve({ ok: true, value: makeDecisionPage() });
    await expect(runPromise2).rejects.toMatchObject({
      message: 'stale-session',
      isStaleSession: true,
      epoch: 1,
      scope: `${SERVER}\0${ORG_A}\0${USER_1}`,
    });
  });
});

describe('Req 2: Scope/epoch cache purge & complete revocation purge (#11677)', () => {
  it('cancels debouncer, resets filters, and removes prior-scope decisions queries while keeping current scope intact on scope and epoch transitions', () => {
    vi.useFakeTimers();
    const keyOrgA = ['meetings', 'decisions', SERVER, ORG_A, USER_1, '', '', '', ''] as const;
    const keyOrgB = ['meetings', 'decisions', SERVER, ORG_B, USER_1, '', '', '', ''] as const;
    const keyOtherUser = ['meetings', 'decisions', SERVER, ORG_A, USER_2, '', '', '', ''] as const;
    const keyUnrelated = ['meetings', 'list', SERVER, ORG_A, USER_1] as const;

    queryHarness.qc.setQueryData(keyOrgA, makeInfiniteData([makeDecisionPage()]));
    queryHarness.qc.setQueryData(keyOrgB, makeInfiniteData([makeDecisionPage()]));
    queryHarness.qc.setQueryData(keyOtherUser, makeInfiniteData([makeDecisionPage()]));
    queryHarness.qc.setQueryData(keyUnrelated, { ok: true });

    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage()]),
    });

    const propsA = defaultProps({ orgSlug: ORG_A });
    const treeA = renderView(propsA);

    // Mount in ORG_A removes stale prior-scope decisions queries while keeping ORG_A + non-decisions intact
    expect(queryHarness.qc.getQueryData(keyOrgA)).toBeDefined();
    expect(queryHarness.qc.getQueryData(keyOrgB)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keyOtherUser)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keyUnrelated)).toBeDefined();

    // Schedule a debounced search and select a series chip in ORG_A
    const inputs = findElements(treeA, (el) => el.type === stubComponents.TextInput);
    expect(inputs).toHaveLength(1);
    (inputs[0]!.props.onChangeText as (v: string) => void)('chiết khấu');
    const chips = findElements(treeA, (el) => el.type === stubComponents.ChoiceChip);
    const seriesChip = chips.find((el) => el.props.label === 'Chuỗi kinh doanh Q4');
    expect(seriesChip).toBeDefined();
    (seriesChip!.props.onPress as () => void)();

    // Re-seed ORG_B cache and switch scope to ORG_B before the debounce timer fires
    queryHarness.qc.setQueryData(keyOrgB, makeInfiniteData([makeDecisionPage()]));
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_B };
    const treeB = renderView(defaultProps({ orgSlug: ORG_B }));

    // Advancing timers must NOT apply ORG_A's pending search query into ORG_B
    vi.advanceTimersByTime(1000);
    const treeBAfterTimer = renderView(defaultProps({ orgSlug: ORG_B }));
    const inputB = findElements(treeBAfterTimer, (el) => el.type === stubComponents.TextInput)[0]!;
    expect(inputB.props.value).toBe('');
    expect(queryHarness.registered?.queryKey[5]).toBe('');
    expect(queryHarness.registered?.queryKey[6]).toBe('');
    expect(treeB).toBeDefined();

    // ORG_A stale decisions query purged; ORG_B current scope intact; unrelated list intact
    expect(queryHarness.qc.getQueryData(keyOrgA)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keyOrgB)).toBeDefined();
    expect(queryHarness.qc.getQueryData(keyUnrelated)).toBeDefined();

    // Now type a search in ORG_B, seed another prior-scope query, and advance cache epoch
    (inputB.props.onChangeText as (v: string) => void)('lịch họp');
    queryHarness.qc.setQueryData(keyOrgA, makeInfiniteData([makeDecisionPage()]));
    runtimeHarness.epoch = 2;
    const treeBEpoch2 = renderView(defaultProps({ orgSlug: ORG_B }));
    vi.advanceTimersByTime(1000);
    const treeBEpoch2After = renderView(defaultProps({ orgSlug: ORG_B }));
    expect(
      findElements(treeBEpoch2After, (el) => el.type === stubComponents.TextInput)[0]!.props.value,
    ).toBe('');
    expect(queryHarness.registered?.queryKey[5]).toBe('');
    expect(queryHarness.qc.getQueryData(keyOrgA)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keyOrgB)).toBeDefined();
    expect(treeBEpoch2).toBeDefined();
  });

  it('purges decisionsQueryKey and meetingsCache completely on revocation and blocks stale cross-tenant revocation', () => {
    const keyOrgADecisions = ['meetings', 'decisions', SERVER, ORG_A, USER_1, '', '', '', ''] as const;
    const keyOrgBDecisions = ['meetings', 'decisions', SERVER, ORG_B, USER_1, '', '', '', ''] as const;
    const keyOtherServer = ['meetings', 'decisions', OTHER_SERVER, ORG_A, USER_1, '', '', '', ''] as const;
    queryHarness.qc.setQueryData(keyOrgADecisions, makeInfiniteData([makeDecisionPage()]));
    queryHarness.qc.setQueryData(keyOrgBDecisions, makeInfiniteData([makeDecisionPage()]));
    queryHarness.qc.setQueryData(keyOtherServer, makeInfiniteData([makeDecisionPage()]));

    const onScopeRevoked = vi.fn();
    // 1. Cross-scope auth error from ORG_B must NOT revoke ORG_A or purge ORG_A cache
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage()]),
      isError: true,
      error: makeQueryError('auth', {
        epoch: 1,
        scope: `${SERVER}\0${ORG_B}\0${USER_1}`,
      }),
    });
    renderView(defaultProps({ onScopeRevoked }));
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(runtimeHarness.clearScope).not.toHaveBeenCalled();
    expect(queryHarness.qc.getQueryData(keyOrgADecisions)).toBeDefined();

    // 2. Same-scope, same-epoch module-disabled error clears scope AND removes decisionsQueryKey (no preserve)
    queryHarness.qc.setQueryData(keyOrgBDecisions, makeInfiniteData([makeDecisionPage()]));
    queryHarness.qc.setQueryData(keyOtherServer, makeInfiniteData([makeDecisionPage()]));
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage()]),
      isError: true,
      error: makeQueryError('module-disabled', {
        epoch: 1,
        scope: `${SERVER}\0${ORG_A}\0${USER_1}`,
      }),
    });
    const revokedTree = renderView(defaultProps({ onScopeRevoked }));

    expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.clearScope).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
    });
    expect(queryHarness.qc.getQueryData(keyOrgADecisions)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(keyOrgBDecisions)).toBeDefined();
    expect(queryHarness.qc.getQueryData(keyOtherServer)).toBeDefined();
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledWith('module-disabled');
    // Stale rows are hidden immediately on revocation and query stays disabled to prevent refetch loops
    expect(getFlatListProps(revokedTree).data).toEqual([]);
    expect(queryHarness.registered?.enabled).toBe(false);

    // An async epoch advance after revocation must NOT reset revokedReason or re-enable the query
    runtimeHarness.epoch += 1;
    renderView(defaultProps({ onScopeRevoked }));
    expect(queryHarness.registered?.enabled).toBe(false);
    runtimeHarness.epoch += 1;
    runtimeHarness.emitSessionChange();
    renderView(defaultProps({ onScopeRevoked }));
    expect(queryHarness.registered?.enabled).toBe(false);
  });
});

describe('Req 3: Suppress stale-session errors & sanitize retryAfterSeconds (#11677)', () => {
  it('identifies stale-session, cross-scope, and cross-epoch errors and suppresses danger banners', () => {
    const scopeA = `${SERVER}\0${ORG_A}\0${USER_1}`;
    const scopeB = `${SERVER}\0${ORG_B}\0${USER_1}`;

    expect(isStaleDecisionsSessionError(makeStaleQueryError(1, scopeA), { currentScope: scopeA, currentEpoch: 1 })).toBe(true);
    expect(isStaleDecisionsSessionError(new Error('stale-session'))).toBe(true);
    expect(isStaleDecisionsSessionError(makeQueryError('refused', { scope: scopeB, epoch: 1 }), { currentScope: scopeA, currentEpoch: 1 })).toBe(true);
    expect(isStaleDecisionsSessionError(makeQueryError('refused', { scope: scopeA, epoch: 1 }), { currentScope: scopeA, currentEpoch: 2 })).toBe(true);
    expect(isStaleDecisionsSessionError(makeQueryError('refused', { scope: scopeA, epoch: 1 }), { currentScope: scopeA, currentEpoch: 1 })).toBe(false);

    // Rendering with a stale-session error renders zero danger banners and zero empty banners
    queryHarness.state = makeQueryState({
      isError: true,
      error: makeStaleQueryError(1, scopeA),
    });
    const tree = renderView(defaultProps());
    const dangerBanners = findElements(
      tree,
      (el) => el.type === stubComponents.Banner && el.props.tone === 'danger',
    );
    expect(dangerBanners).toHaveLength(0);
    expect(getFlatListProps(tree).ListEmptyComponent).toBeUndefined();
  });

  it('clamps retryAfterSeconds to positive integers and falls back cleanly on invalid values', () => {
    expect(clampDecisionsRetryAfterSeconds(0.2)).toBe(1);
    expect(clampDecisionsRetryAfterSeconds(4.2)).toBe(5);
    expect(clampDecisionsRetryAfterSeconds(10)).toBe(10);
    expect(clampDecisionsRetryAfterSeconds(0)).toBeNull();
    expect(clampDecisionsRetryAfterSeconds(-3)).toBeNull();
    expect(clampDecisionsRetryAfterSeconds(-0.1)).toBeNull();
    expect(clampDecisionsRetryAfterSeconds(Number.NaN)).toBeNull();
    expect(clampDecisionsRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampDecisionsRetryAfterSeconds('12')).toBeNull();
    expect(clampDecisionsRetryAfterSeconds(null)).toBeNull();

    // Valid fractional retryAfterSeconds -> rounds up to integer
    queryHarness.state = makeQueryState({
      isError: true,
      error: makeQueryError('rate-limited', { retryAfterSeconds: 4.2, epoch: 1 }),
    });
    const validTree = renderView(defaultProps());
    const validBanner = findElements(
      validTree,
      (el) => el.type === stubComponents.Banner && el.props.tone === 'danger',
    )[0]!;
    expect(collectText(validBanner)).toContain(
      t('meetings.detail.error.rateLimitedWait', { seconds: '5' }),
    );

    // Invalid retryAfterSeconds (NaN / Infinity / 0 / -5) -> falls back to rateLimited message
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5]) {
      queryHarness.state = makeQueryState({
        isError: true,
        error: makeQueryError('rate-limited', { retryAfterSeconds: bad, epoch: 1 }),
      });
      const badTree = renderView(defaultProps());
      const badBanner = findElements(
        badTree,
        (el) => el.type === stubComponents.Banner && el.props.tone === 'danger',
      )[0]!;
      const text = collectText(badBanner);
      expect(text).toContain(t('meetings.detail.error.rateLimited'));
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('Infinity');
    }
  });
});

describe('Req 4: In-flight locks for Retry, pull-to-refresh, Load more, and onOpenMeeting (#11677)', () => {
  it('enforces single-flight lock + busy/disabled + bound-session guard on Retry and pull-to-refresh', async () => {
    const refetchDeferred = createDeferred<unknown>();
    const refetch = vi.fn(() => refetchDeferred.promise);
    queryHarness.state = makeQueryState({
      isError: true,
      error: makeQueryError('refused', { epoch: 1 }),
      refetch,
    });

    const props = defaultProps();
    const tree = renderView(props);
    const retryBtn = findElements(
      tree,
      (el) => el.type === stubComponents.SecondaryButton && el.props.label === t('meetings.decisions.retry'),
    )[0]!;
    const refreshCtrl = findElements(tree, (el) => el.type === stubComponents.RefreshControl)[0]!;

    // Same-frame double tap + concurrent pull-to-refresh -> only 1 refetch call
    (retryBtn.props.onPress as () => void)();
    (retryBtn.props.onPress as () => void)();
    (refreshCtrl.props.onRefresh as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);

    refetchDeferred.resolve({ isSuccess: true });
    await Promise.resolve();
    await Promise.resolve();

    // When isFetching is true, Retry button is busy + disabled and taps are ignored
    queryHarness.state = makeQueryState({
      isError: true,
      error: makeQueryError('refused', { epoch: 1 }),
      isFetching: true,
      refetch,
    });
    const fetchingTree = renderView(props);
    const fetchingRetry = findElements(
      fetchingTree,
      (el) => el.type === stubComponents.SecondaryButton && el.props.label === t('meetings.decisions.retry'),
    )[0]!;
    expect(fetchingRetry.props.busy).toBe(true);
    expect(fetchingRetry.props.disabled).toBe(true);
    (fetchingRetry.props.onPress as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);

    // When session is unbound, Retry and pull-to-refresh are blocked
    runtimeHarness.boundUserId = null;
    queryHarness.state = makeQueryState({
      isError: true,
      error: makeQueryError('refused', { epoch: 1 }),
      isFetching: false,
      refetch,
    });
    const unboundTree = renderView(props);
    const unboundRetry = findElements(
      unboundTree,
      (el) => el.type === stubComponents.SecondaryButton && el.props.label === t('meetings.decisions.retry'),
    )[0]!;
    const unboundRefresh = findElements(
      unboundTree,
      (el) => el.type === stubComponents.RefreshControl,
    )[0]!;
    expect(unboundRetry.props.disabled).toBe(true);
    (unboundRetry.props.onPress as () => void)();
    (unboundRefresh.props.onRefresh as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('enforces single-flight lock + isFetching/isFetchingNextPage + bound-session guard on Load more', async () => {
    const nextDeferred = createDeferred<unknown>();
    const fetchNextPage = vi.fn(() => nextDeferred.promise);
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage({ hasMore: true })]),
      hasNextPage: true,
      fetchNextPage,
    });

    const props = defaultProps();
    const tree = renderView(props);
    const loadMoreBtn = findElements(
      tree,
      (el) => el.type === stubComponents.SecondaryButton && el.props.label === t('meetings.decisions.loadMore'),
    )[0]!;

    // Same-frame double tap -> only 1 fetchNextPage call
    (loadMoreBtn.props.onPress as () => void)();
    (loadMoreBtn.props.onPress as () => void)();
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    nextDeferred.resolve({ isSuccess: true });
    await Promise.resolve();
    await Promise.resolve();

    // Blocked while isFetching is true
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage({ hasMore: true })]),
      hasNextPage: true,
      isFetching: true,
      fetchNextPage,
    });
    const fetchingTree = renderView(props);
    const disabledLoadMore = findElements(
      fetchingTree,
      (el) => el.type === stubComponents.SecondaryButton && el.props.label === t('meetings.decisions.loadMore'),
    )[0]!;
    expect(disabledLoadMore.props.disabled).toBe(true);
    (disabledLoadMore.props.onPress as () => void)();
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    // Blocked while isFetchingNextPage is true
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage({ hasMore: true })]),
      hasNextPage: true,
      isFetchingNextPage: true,
      fetchNextPage,
    });
    const fetchingNextTree = renderView(props);
    const loadingMoreBtn = findElements(
      fetchingNextTree,
      (el) =>
        el.type === stubComponents.SecondaryButton &&
        el.props.label === t('meetings.decisions.loadingMore'),
    )[0]!;
    expect(loadingMoreBtn.props.busy).toBe(true);
    expect(loadingMoreBtn.props.disabled).toBe(true);
    (loadingMoreBtn.props.onPress as () => void)();
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('trims valid meetingId, blocks empty/invisible meetingId, blocks unbound/unmounted sessions, and locks double taps on onOpenMeeting', async () => {
    const onOpenMeeting = vi.fn();
    const paddedRow = makeDecisionRow({ meetingId: `  ${MEETING_1}\u200b  ` });
    const blankRow = makeDecisionRow({ meetingId: '   \u200b\u202e   ', position: 2 });
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage({ rows: [paddedRow, blankRow] })]),
    });

    const tree = renderView(defaultProps({ onOpenMeeting }));
    const validCard = renderCardElement(tree, paddedRow);
    const validPressable = findElements(validCard, (el) => el.type === stubComponents.Pressable)[0]!;
    // Same-frame double tap calls onOpenMeeting once with trimmed ID
    (validPressable.props.onPress as () => void)();
    (validPressable.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);
    expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_1);

    // Release microtask tap lock
    await Promise.resolve();

    // Blank / invisible meetingId card is disabled and does not invoke onOpenMeeting
    const blankCard = renderCardElement(tree, blankRow);
    const blankPressable = findElements(blankCard, (el) => el.type === stubComponents.Pressable)[0]!;
    expect(blankPressable.props.disabled).toBe(true);
    (blankPressable.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // Unbound session blocks onOpenMeeting even on a valid row
    runtimeHarness.boundUserId = null;
    (validPressable.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);

    // Unmounted component blocks onOpenMeeting
    runtimeHarness.boundUserId = USER_1;
    unmountView();
    (validPressable.props.onPress as () => void)();
    expect(onOpenMeeting).toHaveBeenCalledTimes(1);
  });
});

describe('Req 5: Hermes-safe Unicode hygiene, date guard, and alert accessibility (#11677)', () => {
  it('guards formatDecisionDate against non-strings, invalid calendar dates, out-of-range years, and garbage strings', () => {
    expect(formatDecisionDate('2026-12-16', 'vi')).toBe('16/12/2026');
    expect(formatDecisionDate('2026-12-16', 'en')).toBe('2026-12-16');
    expect(formatDecisionDate('2026-12-16T09:00:00.000Z', 'vi')).toMatch(/^\d{2}\/\d{2}\/2026$/);
    expect(formatDecisionDate('2026-02-31', 'vi')).toBe('');
    expect(formatDecisionDate('not-a-date', 'vi')).toBe('');
    expect(formatDecisionDate('1800-01-01', 'vi')).toBe('');
    expect(formatDecisionDate(null, 'vi')).toBe('');
    expect(formatDecisionDate(undefined, 'vi')).toBe('');
    expect(formatDecisionDate(12345, 'vi')).toBe('');
    expect(formatDecisionDate({}, 'vi')).toBe('');
  });

  it('sanitizes decision text, meetingTitle, seriesTitle, filter chips, and card a11y while preserving minHeight: 48', () => {
    const dirtyDecision = `\u202e${'Chốt giá gói năm'.normalize('NFD')}\u0600\u200b\ud800\t🚀\udc00`;
    const dirtyTitle = `\u202e${'Họp quý 4'.normalize('NFD')}\u200b\ud800`;
    const dirtySeries = `\u202e${'Chuỗi tuần'.normalize('NFD')}\u200b`;
    const dirtyDeal = `\u202e${'Gói SME'.normalize('NFD')}\u200b`;
    const dirtyProject = `\u202e${'Dự án ERP'.normalize('NFD')}\u200b`;

    const dirtyRow = makeDecisionRow({
      meetingId: MEETING_2,
      text: dirtyDecision,
      meetingTitle: dirtyTitle,
      heldAt: '2026-02-31',
      seriesId: SERIES_1,
    });
    const dirtyPage = makeDecisionPage({
      rows: [dirtyRow],
      series: [
        { seriesId: SERIES_1, title: dirtySeries, meetings: 2 },
        { seriesId: '00000000-0000-4000-8000-000000000399', title: '\u200b\u202e   ', meetings: 1 },
      ],
      dealOptions: [
        { id: DEAL_1, name: dirtyDeal },
        { id: '00000000-0000-4000-8000-000000000499', name: '\u200b' },
      ],
      projectOptions: [
        { id: PROJECT_1, name: dirtyProject },
        { id: '00000000-0000-4000-8000-000000000599', name: '\ud800' },
      ],
    });
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([dirtyPage]),
    });

    const tree = renderView(defaultProps());
    const chipLabels = findElements(tree, (el) => el.type === stubComponents.ChoiceChip).map(
      (el) => el.props.label,
    );
    expect(chipLabels).toContain('Chuỗi tuần');
    expect(chipLabels).toContain('Gói SME');
    expect(chipLabels).toContain('Dự án ERP');
    // Invisible-only options are dropped instead of rendering blank chips
    expect(chipLabels.every((label) => typeof label === 'string' && label.trim().length > 0)).toBe(true);

    const card = renderCardElement(tree, dirtyRow);
    const pressable = findElements(card, (el) => el.type === stubComponents.Pressable)[0]!;
    const cardStyles = pressable.props.style as Array<Record<string, unknown>>;
    expect(cardStyles.some((s) => s?.minHeight === 48)).toBe(true);

    const cardText = collectText(card);
    expect(cardText).toContain('Chốt giá gói năm 🚀');
    expect(cardText).toContain('Họp quý 4');
    expect(cardText).toContain('Chuỗi tuần');
    expect(cardText).not.toContain('2026-02-31');
    expect(cardText).not.toContain('31/02/2026');
    expect(cardText).not.toContain('\u202e');
    expect(cardText).not.toContain('\u200b');

    const a11yLabel = String(pressable.props.accessibilityLabel ?? '');
    const a11yHint = String(pressable.props.accessibilityHint ?? '');
    expect(a11yLabel).toContain('Chốt giá gói năm 🚀');
    expect(a11yLabel).toContain('Họp quý 4');
    expect(a11yLabel).not.toContain('\u202e');
    expect(a11yLabel).not.toContain('\u200b');
    expect(a11yHint).toContain('Họp quý 4');
    expect(a11yHint).not.toContain('\u202e');
  });

  it('sets accessibilityRole="alert" and appropriate live regions on all 4 status banners', () => {
    // 1. Viewer read-only info banner -> alert + polite
    const viewerTree = renderView(defaultProps({ role: 'viewer' }));
    const viewerBanner = findElements(viewerTree, (el) => el.type === stubComponents.Banner)[0]!;
    expect(viewerBanner.props.tone).toBe('info');
    expect(viewerBanner.props.accessibilityRole).toBe('alert');
    expect(viewerBanner.props.accessibilityLiveRegion).toBe('polite');

    // 2. Offline warn banner -> alert + polite
    resetHooks();
    const offlineTree = renderView(defaultProps({ isReadOnly: true }));
    const offlineBanner = findElements(offlineTree, (el) => el.type === stubComponents.Banner)[0]!;
    expect(offlineBanner.props.tone).toBe('warn');
    expect(offlineBanner.props.accessibilityRole).toBe('alert');
    expect(offlineBanner.props.accessibilityLiveRegion).toBe('polite');

    // 3. Error danger banner -> alert + assertive
    resetHooks();
    queryHarness.state = makeQueryState({
      isError: true,
      error: makeQueryError('refused', { epoch: 1 }),
    });
    const errorTree = renderView(defaultProps());
    const errorBanner = findElements(
      errorTree,
      (el) => el.type === stubComponents.Banner && el.props.tone === 'danger',
    )[0]!;
    expect(errorBanner.props.accessibilityRole).toBe('alert');
    expect(errorBanner.props.accessibilityLiveRegion).toBe('assertive');

    // 4. Empty info banner -> alert + polite
    resetHooks();
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage({ rows: [] })]),
    });
    const emptyTree = renderView(defaultProps());
    const emptyBanner = findElements(emptyTree, (el) => el.type === stubComponents.Banner)[0]!;
    expect(emptyBanner.props.tone).toBe('info');
    expect(emptyBanner.props.accessibilityRole).toBe('alert');
    expect(emptyBanner.props.accessibilityLiveRegion).toBe('polite');
  });
});

describe('Offline recovery, option dedup, typed filters and unmount cleanup (#11084)', () => {
  const retryLabel = t('meetings.decisions.retry');
  const clearFiltersLabel = t('meetings.decisions.clearFilters');
  const buttons = (tree: ReactElement, label: string) =>
    findElements(
      tree,
      (el) => el.type === stubComponents.SecondaryButton && el.props.label === label,
    );

  it('keeps a working Retry on a transient offline error with no loaded data', async () => {
    const refetch = vi.fn(async () => ({ isSuccess: true }));
    queryHarness.state = makeQueryState({
      isError: true,
      error: makeQueryError('offline', { epoch: 1 }),
      refetch,
    });
    const tree = renderView(defaultProps());

    const banners = findElements(tree, (el) => el.type === stubComponents.Banner);
    expect(banners).toHaveLength(1);
    expect(banners[0]!.props.tone).toBe('warn');
    expect(banners[0]!.props.accessibilityRole).toBe('alert');
    expect(banners[0]!.props.accessibilityLiveRegion).toBe('polite');
    expect(collectText(banners[0]!)).toContain(t('meetings.decisions.offline'));

    const retry = buttons(tree, retryLabel);
    expect(retry).toHaveLength(1);
    expect(retry[0]!.props.disabled).toBe(false);
    const onPress = retry[0]!.props.onPress as () => void;
    onPress();
    onPress();
    expect(refetch).toHaveBeenCalledTimes(1);
    await Promise.resolve();
  });

  it('keeps loaded rows and the search box on a transient offline error', () => {
    const data = makeInfiniteData([makeDecisionPage()]);
    queryHarness.state = makeQueryState({
      data,
      isError: true,
      error: makeQueryError('offline', { epoch: 1 }),
    });
    const tree = renderView(defaultProps());
    expect(getFlatListProps(tree).data).toHaveLength(1);
    expect(findElements(tree, (el) => el.type === stubComponents.TextInput)).toHaveLength(1);
    expect(buttons(tree, retryLabel)).toHaveLength(1);
  });

  it('still hides rows and Retry in a read-only session', () => {
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage()]),
      isError: true,
      error: makeQueryError('offline', { epoch: 1 }),
    });
    const tree = renderView(defaultProps({ isReadOnly: true }));
    expect(getFlatListProps(tree).data).toEqual([]);
    expect(buttons(tree, retryLabel)).toHaveLength(0);
    expect(findElements(tree, (el) => el.type === stubComponents.Banner)).toHaveLength(1);
  });

  it('deduplicates filter options by id and keeps the first readable label', () => {
    expect(
      buildDecisionFilterOptions([
        { id: 'a', label: '\u200b' },
        { id: 'a', label: '\u202eAlpha' },
        { id: 'a', label: 'Alpha 2' },
        { id: 'b', label: 'Alpha' },
      ]),
    ).toEqual([
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Alpha' },
    ]);

    queryHarness.state = makeQueryState({
      data: makeInfiniteData([
        makeDecisionPage({
          series: [
            { seriesId: SERIES_1, title: 'S', meetings: 2 },
            { seriesId: SERIES_1, title: 'S', meetings: 2 },
          ],
          dealOptions: [
            { id: DEAL_1, name: 'D' },
            { id: DEAL_1, name: 'D' },
          ],
          projectOptions: [
            { id: PROJECT_1, name: 'P' },
            { id: PROJECT_1, name: 'P' },
          ],
        }),
      ]),
    });
    const labels = findElements(
      renderView(defaultProps()),
      (el) => el.type === stubComponents.ChoiceChip,
    ).map((el) => el.props.label);
    for (const label of ['S', 'D', 'P']) {
      expect(labels.filter((l) => l === label)).toHaveLength(1);
    }
  });

  it('counts typed text as an active filter before the debounce, but not blanks', () => {
    vi.useFakeTimers();
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage({ rows: [] })]),
    });
    const props = defaultProps();
    const type = (tree: ReactElement, text: string) => {
      const input = findElements(tree, (el) => el.type === stubComponents.TextInput)[0]!;
      (input.props.onChangeText as (v: string) => void)(text);
      return renderView(props);
    };

    let tree = renderView(props);
    expect(buttons(tree, clearFiltersLabel)).toHaveLength(0);
    tree = type(tree, '   ');
    expect(buttons(tree, clearFiltersLabel)).toHaveLength(0);
    tree = type(tree, ' ngân sách ');
    expect(buttons(tree, clearFiltersLabel)).toHaveLength(1);
    expect(collectText(getFlatListProps(tree).ListEmptyComponent as ReactNode)).toContain(
      t('meetings.decisions.emptyFiltered'),
    );
    (buttons(tree, clearFiltersLabel)[0]!.props.onPress as () => void)();
    expect(buttons(renderView(props), clearFiltersLabel)).toHaveLength(0);
  });

  it('removes only its own scope from the query cache on unmount', () => {
    const own = ['meetings', 'decisions', SERVER, ORG_A, USER_1, '', '', '', ''];
    const unrelated = ['meetings', 'list', SERVER, ORG_A, USER_1];
    renderView(defaultProps());
    // Written after mount: another scope mounted by then must survive this unmount.
    const other = ['meetings', 'decisions', SERVER, ORG_B, USER_1, '', '', '', ''];
    for (const key of [own, other, unrelated]) queryHarness.qc.setQueryData(key, 'x');
    unmountView();
    expect(queryHarness.qc.getQueryData(own)).toBeUndefined();
    expect(queryHarness.qc.getQueryData(other)).toBe('x');
    expect(queryHarness.qc.getQueryData(unrelated)).toBe('x');
  });

  it('announces the loading state', () => {
    queryHarness.state = makeQueryState({ isPending: true, isFetching: true });
    const empty = getFlatListProps(renderView(defaultProps())).ListEmptyComponent as ReactElement<
      Record<string, unknown>
    >;
    expect(empty.props.accessibilityLiveRegion).toBe('polite');
    const spinner = findElements(empty, (el) => el.type === stubComponents.ActivityIndicator)[0]!;
    expect(spinner.props.accessibilityRole).toBe('progressbar');
    expect(spinner.props.accessibilityLabel).toBe(t('meetings.decisions.loading'));
  });
});

describe('Role query key, revocation filter wipe, isActiveTab guard, search cap, and a11y/header stability (#11008)', () => {
  it('includes role in decisionsQueryKey so role changes do not reuse stale role-scoped cache', () => {
    renderView(defaultProps({ role: 'member' }));
    const memberKey = queryHarness.registered?.queryKey;
    expect(memberKey?.[9]).toBe('member');

    renderView(defaultProps({ role: 'admin' }));
    const adminKey = queryHarness.registered?.queryKey;
    expect(adminKey?.[9]).toBe('admin');
    expect(adminKey).not.toEqual(memberKey);
  });

  it('wipes local search/filter state and hides confidential filter chips and search input on revocation', () => {
    vi.useFakeTimers();
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage()]),
    });
    const props = defaultProps();
    let tree = renderView(props);

    // Type a search term and select a series chip before revocation
    const input = findElements(tree, (el) => el.type === stubComponents.TextInput)[0]!;
    (input.props.onChangeText as (v: string) => void)('chiết khấu');
    const seriesChip = findElements(tree, (el) => el.type === stubComponents.ChoiceChip).find(
      (el) => el.props.label === 'Chuỗi kinh doanh Q4',
    )!;
    (seriesChip.props.onPress as () => void)();
    vi.advanceTimersByTime(500);
    tree = renderView(props);
    expect(queryHarness.registered?.queryKey[5]).toBe('chiết khấu');
    expect(queryHarness.registered?.queryKey[6]).toBe(SERIES_1);

    // Trigger same-scope revocation while previous data is still present
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage()]),
      isError: true,
      error: makeQueryError('auth', { epoch: 1, scope: `${SERVER}\0${ORG_A}\0${USER_1}` }),
    });
    const revokedTree = renderView(props);

    expect(getFlatListProps(revokedTree).data).toEqual([]);
    expect(findElements(revokedTree, (el) => el.type === stubComponents.ChoiceChip)).toHaveLength(0);
    expect(findElements(revokedTree, (el) => el.type === stubComponents.TextInput)).toHaveLength(0);
    expect(
      findElements(
        revokedTree,
        (el) => el.type === stubComponents.SecondaryButton && el.props.label === t('meetings.decisions.retry'),
      ),
    ).toHaveLength(0);
    const dangerBanners = findElements(
      revokedTree,
      (el) => el.type === stubComponents.Banner && el.props.tone === 'danger',
    );
    expect(dangerBanners).toHaveLength(1);
    expect(dangerBanners[0]!.props.accessibilityRole).toBe('alert');
    expect(dangerBanners[0]!.props.accessibilityLiveRegion).toBe('assertive');
    expect(queryHarness.registered?.queryKey[5]).toBe('');
    expect(queryHarness.registered?.queryKey[6]).toBe('');
  });

  it('blocks onOpenMeeting when isActiveTab is false', () => {
    const onOpenMeeting = vi.fn();
    const row = makeDecisionRow();
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage({ rows: [row] })]),
    });

    const inactiveTree = renderView(defaultProps({ isActiveTab: false, onOpenMeeting }));
    const inactiveCard = renderCardElement(inactiveTree, row);
    const inactivePressable = findElements(
      inactiveCard,
      (el) => el.type === stubComponents.Pressable,
    )[0]!;
    expect(inactivePressable.props.disabled).toBe(true);
    (inactivePressable.props.onPress as () => void)();
    expect(onOpenMeeting).not.toHaveBeenCalled();

    // Switching from active to inactive also blocks a previously captured card handler
    resetHooks();
    const activeTree = renderView(defaultProps({ isActiveTab: true, onOpenMeeting }));
    const activeCard = renderCardElement(activeTree, row);
    const activePressable = findElements(
      activeCard,
      (el) => el.type === stubComponents.Pressable,
    )[0]!;
    renderView(defaultProps({ isActiveTab: false, onOpenMeeting }));
    (activePressable.props.onPress as () => void)();
    expect(onOpenMeeting).not.toHaveBeenCalled();
  });

  it('caps search input by Unicode code points without splitting surrogate pairs', () => {
    const emoji = '\u{1F600}';
    const capped = capDecisionSearchInput(emoji.repeat(5), 3);
    expect(Array.from(capped)).toHaveLength(3);
    expect(capped).toBe(emoji.repeat(3));
    expect(capDecisionSearchInput(`a${emoji}b`, 2)).toBe(`a${emoji}`);
    expect(capDecisionSearchInput(emoji.repeat(3), 4)).toBe(emoji.repeat(3));
    expect(capDecisionSearchInput('abc', 3)).toBe('abc');
    expect(capDecisionSearchInput('abc', 0)).toBe('');
    expect(capDecisionSearchInput('abc', -1)).toBe('');
    expect(capDecisionSearchInput(null, 3)).toBe('');

    const props = defaultProps();
    const tree = renderView(props);
    const input = findElements(tree, (el) => el.type === stubComponents.TextInput)[0]!;
    (input.props.onChangeText as (v: string) => void)(emoji.repeat(250));
    const afterTree = renderView(props);
    const afterInput = findElements(afterTree, (el) => el.type === stubComponents.TextInput)[0]!;
    const value = String(afterInput.props.value ?? '');
    expect(Array.from(value)).toHaveLength(200);
    expect(value).toBe(emoji.repeat(200));
  });

  it('uses stable decisionRowKey and memoized ListHeaderComponent across unrelated renders', () => {
    const row = makeDecisionRow({ meetingId: MEETING_1, position: 3 });
    expect(decisionRowKey(row)).toBe(`${MEETING_1}:3`);

    const data = makeInfiniteData([makeDecisionPage({ rows: [row] })]);
    queryHarness.state = makeQueryState({
      data,
      hasNextPage: false,
      isFetchingNextPage: false,
    });
    const props = defaultProps();
    const tree1 = renderView(props);
    const list1 = getFlatListProps(tree1);
    expect(list1.keyExtractor).toBe(decisionRowKey);

    // Changing pagination footer state alone must preserve the memoized ListHeaderComponent reference
    queryHarness.state = makeQueryState({
      data,
      hasNextPage: true,
      isFetchingNextPage: true,
    });
    const tree2 = renderView(props);
    const list2 = getFlatListProps(tree2);
    expect(list2.keyExtractor).toBe(decisionRowKey);
    expect(list2.ListHeaderComponent).toBe(list1.ListHeaderComponent);
  });

  it('enforces TextInput 44px target & hint, live regions on word/result caps, and filter section headers', () => {
    queryHarness.state = makeQueryState({
      data: makeInfiniteData([makeDecisionPage({ capped: true })]),
    });
    const props = defaultProps();
    let tree = renderView(props);

    const input = findElements(tree, (el) => el.type === stubComponents.TextInput)[0]!;
    expect(input.props.accessibilityHint).toBe(t('meetings.decisions.searchPlaceholder'));
    const inputStyles = input.props.style as Array<Record<string, unknown>>;
    expect(inputStyles.some((s) => s?.minHeight === 44)).toBe(true);

    // Trigger wordsMaxHint live region
    (input.props.onChangeText as (v: string) => void)('a b c d e f g h i j k l m n o p');
    tree = renderView(props);
    const alertViews = findElements(
      tree,
      (el) =>
        el.type === stubComponents.View &&
        el.props.accessibilityRole === 'alert' &&
        el.props.accessibilityLiveRegion === 'polite',
    );
    expect(
      alertViews.some((el) =>
        collectText(el).includes(t('meetings.decisions.wordsMaxHint', { count: '8' })),
      ),
    ).toBe(true);

    // Capped footer notice has polite live region
    const footer = getFlatListProps(tree).ListFooterComponent as ReactNode;
    const footerPolite = findElements(
      footer,
      (el) => el.type === stubComponents.View && el.props.accessibilityLiveRegion === 'polite',
    );
    expect(
      footerPolite.some((el) => collectText(el).includes(t('meetings.decisions.capped'))),
    ).toBe(true);

    // Filter section headings use accessibilityRole="header" and chips carry group-contextual labels
    const headers = findElements(
      tree,
      (el) => el.type === stubComponents.Text && el.props.accessibilityRole === 'header',
    ).map((el) => collectText(el));
    expect(headers).toContain(t('meetings.decisions.filterSeriesLabel'));
    expect(headers).toContain(t('meetings.decisions.filterDealLabel'));
    expect(headers).toContain(t('meetings.decisions.filterProjectLabel'));

    const chips = findElements(tree, (el) => el.type === stubComponents.ChoiceChip);
    expect(
      chips.some(
        (el) =>
          el.props.accessibilityLabel ===
          `${t('meetings.decisions.filterSeriesLabel')}: Chuỗi kinh doanh Q4`,
      ),
    ).toBe(true);
  });
});
