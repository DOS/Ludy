// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral and regression tests for Mobile MeetingsPersonalSettingsModal (#10052):
// synchronous double-tap ref locks, deduplicated parallel revocation callbacks,
// safe externalBrowser.openWeb rejection & cross-scope feedback isolation,
// in-flight modal dismissal blocking, disabled Retry while fetching,
// mountedRef checks on query error/revocation paths, and user-scoped query invalidation.

import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { ServerPolicy } from '../src/config.ts';
import { createTranslator } from '../src/i18n.ts';
import type {
  CalendarConnectionItem,
  MorningNoticeState,
  WeeklyNoticeState,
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
  reject: (reason?: unknown) => void;
}

type QueryKind = 'calendar-connections' | 'morning-notice' | 'weekly-notice';

interface MockQueryState {
  data: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  error: (Error & { reason?: string }) | null;
  refetch: ReturnType<typeof vi.fn>;
}

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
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
    serverPolicy: { kind: 'custom' } as ServerPolicy,
    listeners,
    clearScope: vi.fn(async (_scope: unknown) => undefined),
    reportKernelError: vi.fn(),
    emitSessionChange() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
});

const browserMock = vi.hoisted(() => ({
  openWeb: vi.fn(),
}));

const actionsMock = vi.hoisted(() => ({
  loadCalendarConnections: vi.fn(),
  loadMorningNotice: vi.fn(),
  loadWeeklyNotice: vi.fn(),
  setCalendarReadEvents: vi.fn(),
  setMorningNotice: vi.fn(),
  setWeeklyNotice: vi.fn(),
}));

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  registered: new Map<QueryKind, RegisteredQuery>(),
  states: {
    'calendar-connections': {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
    'morning-notice': {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
    'weekly-notice': {
      data: undefined,
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    },
  } as Record<QueryKind, MockQueryState>,
}));

const stubComponents = vi.hoisted(() => {
  const Modal = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const CheckboxRow = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const LinkButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  return {
    Modal,
    View,
    ScrollView,
    Text,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    CheckboxRow,
    ChoiceChip,
    LinkButton,
    SecondaryButton,
    SectionHeading,
    Title,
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
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: {
      queryKey: readonly unknown[];
      queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
      enabled?: boolean;
    }) => {
      const kind = options.queryKey[1] as QueryKind;
      queryHarness.registered.set(kind, {
        queryKey: options.queryKey,
        queryFn: options.queryFn,
        enabled: options.enabled !== false,
      });
      return queryHarness.states[kind];
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  Modal: stubComponents.Modal,
  ScrollView: stubComponents.ScrollView,
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/platform/browser.ts', () => ({
  externalBrowser: {
    openWeb: (...args: unknown[]) => browserMock.openWeb(...args),
  },
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translate = makeTranslator('vi');
  return {
    clientFor: () => ({}),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      clearScope: (scope: unknown) => runtimeHarness.clearScope(scope),
    },
    get SERVER_POLICY() {
      return runtimeHarness.serverPolicy;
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
    t: translate,
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubComponents.Badge,
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  CheckboxRow: stubComponents.CheckboxRow,
  ChoiceChip: stubComponents.ChoiceChip,
  LinkButton: stubComponents.LinkButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
  Title: stubComponents.Title,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>(
    {},
    {
      get: () => ({}),
    },
  ),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8f9fa',
    border: '#d0d7de',
    text: '#111827',
    muted: '#6b7280',
    primary: '#2563eb',
    primaryText: '#ffffff',
    danger: '#dc2626',
    dangerText: '#ffffff',
    warning: '#d97706',
    warningBg: '#fef3c7',
    success: '#16a34a',
    badgeBg: '#e5e7eb',
    badgeText: '#111827',
  }),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadCalendarConnections: (...args: unknown[]) => actionsMock.loadCalendarConnections(...args),
  loadMorningNotice: (...args: unknown[]) => actionsMock.loadMorningNotice(...args),
  loadWeeklyNotice: (...args: unknown[]) => actionsMock.loadWeeklyNotice(...args),
  setCalendarReadEvents: (...args: unknown[]) => actionsMock.setCalendarReadEvents(...args),
  setMorningNotice: (...args: unknown[]) => actionsMock.setMorningNotice(...args),
  setWeeklyNotice: (...args: unknown[]) => actionsMock.setWeeklyNotice(...args),
}));

const { QueryClient: RealQueryClient } = await import('@tanstack/react-query');
const { MeetingsPersonalSettingsModal } = await import(
  '../src/screens/meetings/MeetingsPersonalSettingsModal.tsx'
);

type ModalProps = Parameters<typeof MeetingsPersonalSettingsModal>[0];

const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const CONN_1 = '00000000-0000-4000-8000-000000000401';

function makeConnection(overrides: Partial<CalendarConnectionItem> = {}): CalendarConnectionItem {
  return {
    id: CONN_1,
    provider: 'google',
    displayName: 'owner@example.test',
    status: 'active',
    statusReason: null,
    lastSyncedAt: '2026-12-18T01:00:00.000Z',
    writeBack: false,
    canWriteBack: true,
    writeBackTodos: false,
    todoWriteBackTitles: false,
    readEvents: false,
    canReadEvents: true,
    connectedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeMorningState(overrides: Partial<MorningNoticeState> = {}): MorningNoticeState {
  return {
    enabled: false,
    minute: 420,
    timeZone: 'Asia/Ho_Chi_Minh',
    language: 'vi',
    content: 'count',
    vyLines: false,
    ...overrides,
  };
}

function makeWeeklyState(overrides: Partial<WeeklyNoticeState> = {}): WeeklyNoticeState {
  return {
    enabled: false,
    minute: 480,
    timeZone: 'Asia/Ho_Chi_Minh',
    language: 'vi',
    ...overrides,
  };
}

function makeProps(overrides: Partial<ModalProps> = {}): ModalProps {
  return {
    visible: true,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'owner',
    locale: 'vi',
    isReadOnly: false,
    onClose: vi.fn(),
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
    if (cur.type === component) {
      out.push(cur as ReactElement<Record<string, unknown>>);
    }
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function findByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function requireByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> {
  const found = findByLabel(node, component, label);
  if (!found) {
    throw new Error(`Expected element with label "${label}"`);
  }
  return found;
}

function collectText(node: ReactNode): string[] {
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
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function runRegisteredQuery(kind: QueryKind, signal?: AbortSignal): Promise<unknown> {
  const entry = queryHarness.registered.get(kind);
  if (!entry) {
    throw new Error(`Query ${kind} was not registered`);
  }
  return entry.queryFn({ signal: signal ?? new AbortController().signal });
}

function createModalDriver() {
  let latestProps: ModalProps | null = null;
  let latestTree: ReactElement<Record<string, unknown>> | null = null;

  function renderOnce(props: ModalProps): ReactElement<Record<string, unknown>> {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = MeetingsPersonalSettingsModal(props) as ReactElement<Record<string, unknown>>;
    latestTree = tree;

    const pending = hookDriver.pendingEffects.splice(0);
    for (const item of pending) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') {
        prev.cleanup();
      }
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
    return tree;
  }

  function render(props: ModalProps): ReactElement<Record<string, unknown>> {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('MeetingsPersonalSettingsModal exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactElement<Record<string, unknown>> {
    if (!latestProps) {
      throw new Error('Cannot flush before initial render');
    }
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    if (!latestTree) {
      throw new Error('Missing rendered tree');
    }
    return latestTree;
  }

  async function settle(): Promise<ReactElement<Record<string, unknown>>> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
    }
    if (!latestTree) {
      throw new Error('Missing rendered tree');
    }
    return latestTree;
  }

  function unmount() {
    for (const record of hookDriver.effects) {
      if (record && typeof record.cleanup === 'function') {
        record.cleanup();
      }
    }
    hookDriver.effects = [];
  }

  return {
    render,
    flushDirty,
    settle,
    unmount,
    tree: () => {
      if (!latestTree) throw new Error('No tree rendered yet');
      return latestTree;
    },
  };
}

describe('MeetingsPersonalSettingsModal hardening (#10052)', () => {
  let activeDriver: ReturnType<typeof createModalDriver> | null = null;

  beforeEach(() => {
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

    runtimeHarness.epoch = 1;
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
    };
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.serverPolicy = { kind: 'custom' };
    runtimeHarness.listeners.clear();
    runtimeHarness.clearScope.mockReset();
    runtimeHarness.clearScope.mockResolvedValue(undefined);
    runtimeHarness.reportKernelError.mockReset();

    browserMock.openWeb.mockReset();
    actionsMock.loadCalendarConnections.mockReset();
    actionsMock.loadMorningNotice.mockReset();
    actionsMock.loadWeeklyNotice.mockReset();
    actionsMock.setCalendarReadEvents.mockReset();
    actionsMock.setMorningNotice.mockReset();
    actionsMock.setWeeklyNotice.mockReset();

    queryHarness.qc = new RealQueryClient();
    queryHarness.registered.clear();
    queryHarness.states['calendar-connections'] = {
      data: [makeConnection()],
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    };
    queryHarness.states['morning-notice'] = {
      data: makeMorningState(),
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    };
    queryHarness.states['weekly-notice'] = {
      data: makeWeeklyState(),
      isPending: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    };
  });

  afterEach(() => {
    activeDriver?.unmount();
    activeDriver = null;
    queryHarness.qc.clear();
  });

  it('blocks rapid double-taps before React flushes on calendar toggle, morning save, weekly save, and open calendar web, then releases locks in finally', async () => {
    const calDeferred = createDeferred<{
      ok: true;
      value: { connectionId: string; readEvents: boolean };
    }>();
    const morningDeferred = createDeferred<{ ok: true; value: MorningNoticeState }>();
    const weeklyDeferred = createDeferred<{ ok: true; value: WeeklyNoticeState }>();
    const webDeferred = createDeferred<boolean>();

    actionsMock.setCalendarReadEvents
      .mockReturnValueOnce(calDeferred.promise)
      .mockResolvedValueOnce({ ok: true, value: { connectionId: CONN_1, readEvents: false } });
    actionsMock.setMorningNotice
      .mockReturnValueOnce(morningDeferred.promise)
      .mockResolvedValueOnce({ ok: true, value: makeMorningState({ enabled: false }) });
    actionsMock.setWeeklyNotice
      .mockReturnValueOnce(weeklyDeferred.promise)
      .mockResolvedValueOnce({ ok: true, value: makeWeeklyState({ enabled: false }) });
    browserMock.openWeb.mockReturnValueOnce(webDeferred.promise).mockResolvedValueOnce(true);

    queryHarness.states['calendar-connections'].data = [
      makeConnection({ id: CONN_1, readEvents: false, canReadEvents: true }),
      makeConnection({
        id: '00000000-0000-4000-8000-000000000402',
        displayName: 'expired@example.test',
        status: 'expired',
        canReadEvents: false,
      }),
    ];

    const driver = createModalDriver();
    activeDriver = driver;
    const tree = driver.render(makeProps());

    const calendarCheckbox = findByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.calendar.readEventsToggle'),
    );
    const morningCheckbox = findByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.morning.enableLabel'),
    );
    const weeklyCheckbox = findByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.weekly.enableLabel'),
    );
    const openWebButton = findByLabel(
      tree,
      stubComponents.SecondaryButton,
      t('meetings.settings.calendar.openWeb'),
    );

    expect(calendarCheckbox).toBeDefined();
    expect(morningCheckbox).toBeDefined();
    expect(weeklyCheckbox).toBeDefined();
    expect(openWebButton).toBeDefined();

    // Fire two synchronous taps on each control before React flushes state
    const onCalToggle = calendarCheckbox?.props['onToggle'] as () => void;
    onCalToggle();
    onCalToggle();
    expect(actionsMock.setCalendarReadEvents).toHaveBeenCalledTimes(1);

    const onMorningToggle = morningCheckbox?.props['onToggle'] as () => void;
    onMorningToggle();
    onMorningToggle();
    expect(actionsMock.setMorningNotice).toHaveBeenCalledTimes(1);

    const onWeeklyToggle = weeklyCheckbox?.props['onToggle'] as () => void;
    onWeeklyToggle();
    onWeeklyToggle();
    expect(actionsMock.setWeeklyNotice).toHaveBeenCalledTimes(1);

    const onOpenWeb = openWebButton?.props['onPress'] as () => void;
    onOpenWeb();
    onOpenWeb();
    expect(browserMock.openWeb).toHaveBeenCalledTimes(1);

    // Resolve all in-flight promises and verify locks are released in finally
    calDeferred.resolve({ ok: true, value: { connectionId: CONN_1, readEvents: true } });
    morningDeferred.resolve({ ok: true, value: makeMorningState({ enabled: true }) });
    weeklyDeferred.resolve({ ok: true, value: makeWeeklyState({ enabled: true }) });
    webDeferred.resolve(true);

    const settledTree = await driver.settle();

    const calAfter = requireByLabel(
      settledTree,
      stubComponents.CheckboxRow,
      t('meetings.settings.calendar.readEventsToggle'),
    );
    const morningAfter = requireByLabel(
      settledTree,
      stubComponents.CheckboxRow,
      t('meetings.settings.morning.enableLabel'),
    );
    const weeklyAfter = requireByLabel(
      settledTree,
      stubComponents.CheckboxRow,
      t('meetings.settings.weekly.enableLabel'),
    );
    const openWebAfter = requireByLabel(
      settledTree,
      stubComponents.SecondaryButton,
      t('meetings.settings.calendar.openWeb'),
    );

    (calAfter.props['onToggle'] as () => void)();
    (morningAfter.props['onToggle'] as () => void)();
    (weeklyAfter.props['onToggle'] as () => void)();
    (openWebAfter.props['onPress'] as () => void)();

    expect(actionsMock.setCalendarReadEvents).toHaveBeenCalledTimes(2);
    expect(actionsMock.setMorningNotice).toHaveBeenCalledTimes(2);
    expect(actionsMock.setWeeklyNotice).toHaveBeenCalledTimes(2);
    expect(browserMock.openWeb).toHaveBeenCalledTimes(2);
    await driver.settle();
  });

  it('deduplicates parallel revocation failures across the 3 settings queries and resets revokedRef on reopen or scope switch', async () => {
    const removeSpy = vi.spyOn(queryHarness.qc, 'removeQueries');
    const onScopeRevoked = vi.fn();
    const onClose = vi.fn();
    const props = makeProps({ onScopeRevoked, onClose });

    const calDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    const morningDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    const weeklyDeferred = createDeferred<{ ok: false; reason: 'module-disabled' }>();

    actionsMock.loadCalendarConnections.mockReturnValueOnce(calDeferred.promise);
    actionsMock.loadMorningNotice.mockReturnValueOnce(morningDeferred.promise);
    actionsMock.loadWeeklyNotice.mockReturnValueOnce(weeklyDeferred.promise);

    const driver = createModalDriver();
    activeDriver = driver;
    driver.render(props);

    const p1 = runRegisteredQuery('calendar-connections');
    const p2 = runRegisteredQuery('morning-notice');
    const p3 = runRegisteredQuery('weekly-notice');

    calDeferred.resolve({ ok: false, reason: 'auth' });
    await Promise.allSettled([p1]);

    // Simulate parent hiding modal after first onClose before remaining queries settle
    driver.render({ ...props, visible: false });

    morningDeferred.resolve({ ok: false, reason: 'auth' });
    weeklyDeferred.resolve({ ok: false, reason: 'module-disabled' });
    await Promise.allSettled([p2, p3]);
    await driver.settle();

    expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledWith('auth');
    expect(onClose).toHaveBeenCalledTimes(1);

    // Reopening the modal resets revokedRef so a new revocation fires once again
    driver.render({ ...props, visible: true });
    actionsMock.loadCalendarConnections.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });
    actionsMock.loadMorningNotice.mockResolvedValueOnce({
      ok: false,
      reason: 'module-disabled',
    });

    await Promise.allSettled([
      runRegisteredQuery('calendar-connections'),
      runRegisteredQuery('morning-notice'),
    ]);
    await driver.settle();

    expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(2);
    expect(removeSpy).toHaveBeenCalledTimes(2);
    expect(onScopeRevoked).toHaveBeenCalledTimes(2);
    expect(onScopeRevoked).toHaveBeenLastCalledWith('module-disabled');
    expect(onClose).toHaveBeenCalledTimes(2);

    // Switching scope while visible also resets revokedRef for the new org
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_B,
    };
    driver.render({ ...props, visible: true, orgSlug: ORG_B });
    actionsMock.loadWeeklyNotice.mockResolvedValueOnce({ ok: false, reason: 'auth' });

    await Promise.allSettled([runRegisteredQuery('weekly-notice')]);
    await driver.settle();

    expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(3);
    expect(onScopeRevoked).toHaveBeenCalledTimes(3);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('checks mountedRef.current in query error/revocation paths so unmounted queries never revoke or close', async () => {
    const onScopeRevoked = vi.fn();
    const onClose = vi.fn();
    const calDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    const morningDeferred = createDeferred<{ ok: false; reason: 'module-disabled' }>();
    const weeklyDeferred = createDeferred<{ ok: false; reason: 'auth' }>();

    actionsMock.loadCalendarConnections.mockReturnValueOnce(calDeferred.promise);
    actionsMock.loadMorningNotice.mockReturnValueOnce(morningDeferred.promise);
    actionsMock.loadWeeklyNotice.mockReturnValueOnce(weeklyDeferred.promise);

    const driver = createModalDriver();
    activeDriver = driver;
    driver.render(makeProps({ onScopeRevoked, onClose }));

    const p1 = runRegisteredQuery('calendar-connections');
    const p2 = runRegisteredQuery('morning-notice');
    const p3 = runRegisteredQuery('weekly-notice');

    driver.unmount();

    calDeferred.resolve({ ok: false, reason: 'auth' });
    morningDeferred.resolve({ ok: false, reason: 'module-disabled' });
    weeklyDeferred.resolve({ ok: false, reason: 'auth' });

    const results = await Promise.allSettled([p1, p2, p3]);
    for (const res of results) {
      expect(res.status).toBe('rejected');
    }

    expect(runtimeHarness.clearScope).not.toHaveBeenCalled();
    expect(onScopeRevoked).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('catches rejected externalBrowser.openWeb safely without unhandled rejections and prevents cross-org/user/epoch feedback leaks', async () => {
    queryHarness.states['calendar-connections'].data = [];

    const firstRejection = createDeferred<boolean>();
    const staleOrgRejection = createDeferred<boolean>();
    const staleEpochRejection = createDeferred<boolean>();
    browserMock.openWeb
      .mockReturnValueOnce(firstRejection.promise)
      .mockReturnValueOnce(staleOrgRejection.promise)
      .mockReturnValueOnce(staleEpochRejection.promise);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const driver = createModalDriver();
      activeDriver = driver;
      const baseProps = makeProps();
      const tree = driver.render(baseProps);

      // 1. Direct rejection shows inline webError feedback and releases lock
      const openBtn = requireByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.settings.calendar.openWeb'),
      );
      (openBtn.props['onPress'] as () => void)();

      firstRejection.reject(new Error('browser launch crashed'));
      const afterRejectTree = await driver.settle();

      expect(collectText(afterRejectTree)).toContain(t('meetings.settings.calendar.webError'));
      expect(unhandled).toHaveLength(0);

      // 2. Slow rejection across org/user switch must NOT write webFeedback into new session
      const openBtn2 = requireByLabel(
        afterRejectTree,
        stubComponents.SecondaryButton,
        t('meetings.settings.calendar.openWeb'),
      );
      (openBtn2.props['onPress'] as () => void)();

      runtimeHarness.sessionState = {
        status: 'active',
        serverUrl: SERVER,
        orgSlug: ORG_B,
      };
      runtimeHarness.boundUserId = USER_2;
      driver.render({ ...baseProps, orgSlug: ORG_B, userId: USER_2 });

      staleOrgRejection.reject(new Error('late org A failure'));
      const newOrgTree = await driver.settle();
      expect(collectText(newOrgTree)).not.toContain(t('meetings.settings.calendar.webError'));

      // 3. Slow rejection after meetingsCache.epoch() change must NOT write webFeedback
      const openBtn3 = requireByLabel(
        newOrgTree,
        stubComponents.SecondaryButton,
        t('meetings.settings.calendar.openWeb'),
      );
      (openBtn3.props['onPress'] as () => void)();

      runtimeHarness.epoch += 1;
      staleEpochRejection.reject(new Error('stale epoch failure'));
      const postEpochTree = await driver.settle();
      expect(collectText(postEpochTree)).not.toContain(t('meetings.settings.calendar.webError'));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('blocks Modal.onRequestClose and header close button while calendar, morning, or weekly mutations are in flight', async () => {
    const onClose = vi.fn();
    const calDeferred = createDeferred<{
      ok: true;
      value: { connectionId: string; readEvents: boolean };
    }>();
    const morningDeferred = createDeferred<{ ok: true; value: MorningNoticeState }>();
    const weeklyDeferred = createDeferred<{ ok: true; value: WeeklyNoticeState }>();

    actionsMock.setCalendarReadEvents.mockReturnValueOnce(calDeferred.promise);
    actionsMock.setMorningNotice.mockReturnValueOnce(morningDeferred.promise);
    actionsMock.setWeeklyNotice.mockReturnValueOnce(weeklyDeferred.promise);

    const driver = createModalDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ onClose }));

    // Case 1: calendar toggle in flight (both pre-flush synchronous ref check and post-flush state)
    const calCheckbox = requireByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.calendar.readEventsToggle'),
    );
    (calCheckbox.props['onToggle'] as () => void)();

    // Synchronous close attempt before React flushes
    (tree.props['onRequestClose'] as () => void)();
    expect(onClose).not.toHaveBeenCalled();

    // Flush state and verify header Close button is disabled and onRequestClose is still blocked
    tree = driver.flushDirty();
    const headerCloseBusy = requireByLabel(
      tree,
      stubComponents.LinkButton,
      t('meetings.settings.close'),
    );
    expect(headerCloseBusy.props['disabled']).toBe(true);
    (headerCloseBusy.props['onPress'] as () => void)();
    (tree.props['onRequestClose'] as () => void)();
    expect(onClose).not.toHaveBeenCalled();

    calDeferred.resolve({ ok: true, value: { connectionId: CONN_1, readEvents: true } });
    tree = await driver.settle();

    // Case 2: morning save in flight
    const morningCheckbox = requireByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.morning.enableLabel'),
    );
    (morningCheckbox.props['onToggle'] as () => void)();
    tree = driver.flushDirty();
    expect(
      requireByLabel(tree, stubComponents.LinkButton, t('meetings.settings.close')).props[
        'disabled'
      ],
    ).toBe(true);
    (tree.props['onRequestClose'] as () => void)();
    expect(onClose).not.toHaveBeenCalled();

    morningDeferred.resolve({ ok: true, value: makeMorningState({ enabled: true }) });
    tree = await driver.settle();

    // Case 3: weekly save in flight
    const weeklyCheckbox = requireByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.weekly.enableLabel'),
    );
    (weeklyCheckbox.props['onToggle'] as () => void)();
    tree = driver.flushDirty();
    expect(
      requireByLabel(tree, stubComponents.LinkButton, t('meetings.settings.close')).props[
        'disabled'
      ],
    ).toBe(true);
    (tree.props['onRequestClose'] as () => void)();
    expect(onClose).not.toHaveBeenCalled();

    weeklyDeferred.resolve({ ok: true, value: makeWeeklyState({ enabled: true }) });
    tree = await driver.settle();

    // Once all mutations settle, close is enabled and invokes onClose
    const headerCloseIdle = requireByLabel(
      tree,
      stubComponents.LinkButton,
      t('meetings.settings.close'),
    );
    expect(headerCloseIdle.props['disabled']).toBe(false);
    (headerCloseIdle.props['onPress'] as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);
    (tree.props['onRequestClose'] as () => void)();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('disables section Retry buttons while isFetching is true and enables refetch once idle', () => {
    const calRefetch = vi.fn();
    const morningRefetch = vi.fn();
    const weeklyRefetch = vi.fn();

    queryHarness.states['calendar-connections'] = {
      data: undefined,
      isPending: false,
      isError: true,
      isFetching: true,
      error: Object.assign(new Error('network'), { reason: 'network' }),
      refetch: calRefetch,
    };
    queryHarness.states['morning-notice'] = {
      data: undefined,
      isPending: false,
      isError: true,
      isFetching: true,
      error: Object.assign(new Error('network'), { reason: 'network' }),
      refetch: morningRefetch,
    };
    queryHarness.states['weekly-notice'] = {
      data: undefined,
      isPending: false,
      isError: true,
      isFetching: true,
      error: Object.assign(new Error('network'), { reason: 'network' }),
      refetch: weeklyRefetch,
    };

    const driver = createModalDriver();
    activeDriver = driver;
    const props = makeProps();
    const fetchingTree = driver.render(props);

    const retryButtonsFetching = findElementsByType(
      fetchingTree,
      stubComponents.SecondaryButton,
    ).filter((el) => el.props['label'] === t('meetings.today.retry'));
    expect(retryButtonsFetching).toHaveLength(3);
    for (const btn of retryButtonsFetching) {
      expect(btn.props['disabled']).toBe(true);
      (btn.props['onPress'] as () => void)();
    }
    expect(calRefetch).not.toHaveBeenCalled();
    expect(morningRefetch).not.toHaveBeenCalled();
    expect(weeklyRefetch).not.toHaveBeenCalled();

    // Flip isFetching to false and verify Retry buttons re-enable and invoke refetch
    queryHarness.states['calendar-connections'].isFetching = false;
    queryHarness.states['morning-notice'].isFetching = false;
    queryHarness.states['weekly-notice'].isFetching = false;

    const idleTree = driver.render(props);
    const retryButtonsIdle = findElementsByType(idleTree, stubComponents.SecondaryButton).filter(
      (el) => el.props['label'] === t('meetings.today.retry'),
    );
    expect(retryButtonsIdle).toHaveLength(3);
    for (const btn of retryButtonsIdle) {
      expect(btn.props['disabled']).toBe(false);
      (btn.props['onPress'] as () => void)();
    }
    expect(calRefetch).toHaveBeenCalledTimes(1);
    expect(morningRefetch).toHaveBeenCalledTimes(1);
    expect(weeklyRefetch).toHaveBeenCalledTimes(1);
  });

  it('scopes invalidateQueries by userId on calendar read-events success and error without invalidating another user in the same org', async () => {
    const user1TodayKey = ['meetings', 'today', SERVER, ORG_A, USER_1] as const;
    const user1AgendaKey = ['meetings', 'agenda', SERVER, ORG_A, USER_1] as const;
    const user1PrepKey = ['meetings', 'prep', SERVER, ORG_A, USER_1] as const;
    const user1CalKey = ['meetings', 'calendar-connections', SERVER, ORG_A, USER_1] as const;

    const user2TodayKey = ['meetings', 'today', SERVER, ORG_A, USER_2] as const;
    const user2AgendaKey = ['meetings', 'agenda', SERVER, ORG_A, USER_2] as const;
    const user2PrepKey = ['meetings', 'prep', SERVER, ORG_A, USER_2] as const;
    const user2CalKey = ['meetings', 'calendar-connections', SERVER, ORG_A, USER_2] as const;

    for (const key of [
      user1TodayKey,
      user1AgendaKey,
      user1PrepKey,
      user2TodayKey,
      user2AgendaKey,
      user2PrepKey,
    ]) {
      queryHarness.qc.setQueryData(key, { seeded: true });
    }
    queryHarness.qc.setQueryData(user1CalKey, [makeConnection({ id: CONN_1, readEvents: false })]);
    queryHarness.qc.setQueryData(user2CalKey, [makeConnection({ id: CONN_1, readEvents: false })]);

    const invalidateSpy = vi.spyOn(queryHarness.qc, 'invalidateQueries');

    actionsMock.setCalendarReadEvents
      .mockResolvedValueOnce({
        ok: true,
        value: { connectionId: CONN_1, readEvents: true },
      })
      .mockResolvedValueOnce({
        ok: false,
        reason: 'calendar-not-active',
        code: 'CALENDAR_NOT_ACTIVE',
      });

    const driver = createModalDriver();
    activeDriver = driver;
    let tree = driver.render(makeProps({ userId: USER_1 }));

    const calCheckbox = requireByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.calendar.readEventsToggle'),
    );
    (calCheckbox.props['onToggle'] as () => void)();
    tree = await driver.settle();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: user1TodayKey });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: user1AgendaKey });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: user1PrepKey });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: user1CalKey });

    // USER_1 queries are invalidated; USER_2 queries in the same org remain fresh
    expect(queryHarness.qc.getQueryState(user1TodayKey)?.isInvalidated).toBe(true);
    expect(queryHarness.qc.getQueryState(user1AgendaKey)?.isInvalidated).toBe(true);
    expect(queryHarness.qc.getQueryState(user1PrepKey)?.isInvalidated).toBe(true);
    expect(queryHarness.qc.getQueryState(user1CalKey)?.isInvalidated).toBe(true);

    expect(queryHarness.qc.getQueryState(user2TodayKey)?.isInvalidated).toBe(false);
    expect(queryHarness.qc.getQueryState(user2AgendaKey)?.isInvalidated).toBe(false);
    expect(queryHarness.qc.getQueryState(user2PrepKey)?.isInvalidated).toBe(false);
    expect(queryHarness.qc.getQueryState(user2CalKey)?.isInvalidated).toBe(false);

    // Re-seed USER_1 & USER_2 calendar-connections cleanly and test error-path invalidation
    queryHarness.qc.setQueryData(user1CalKey, [makeConnection({ id: CONN_1, readEvents: true })]);
    queryHarness.qc.setQueryData(user2CalKey, [makeConnection({ id: CONN_1, readEvents: false })]);
    invalidateSpy.mockClear();

    const calCheckbox2 = requireByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.calendar.readEventsToggle'),
    );
    (calCheckbox2.props['onToggle'] as () => void)();
    await driver.settle();

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: user1CalKey });
    expect(queryHarness.qc.getQueryState(user1CalKey)?.isInvalidated).toBe(true);
    expect(queryHarness.qc.getQueryState(user2CalKey)?.isInvalidated).toBe(false);
  });

  it('deduplicates revocation triggered by morning/weekly save failures and clears in-flight locks', async () => {
    const onScopeRevoked = vi.fn();
    const onClose = vi.fn();
    const morningDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    const weeklyDeferred = createDeferred<{ ok: false; reason: 'module-disabled' }>();

    actionsMock.setMorningNotice.mockReturnValueOnce(morningDeferred.promise);
    actionsMock.setWeeklyNotice.mockReturnValueOnce(weeklyDeferred.promise);

    const driver = createModalDriver();
    activeDriver = driver;
    const props = makeProps({ onScopeRevoked, onClose });
    const tree = driver.render(props);

    const morningCheckbox = requireByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.morning.enableLabel'),
    );
    const weeklyCheckbox = requireByLabel(
      tree,
      stubComponents.CheckboxRow,
      t('meetings.settings.weekly.enableLabel'),
    );

    (morningCheckbox.props['onToggle'] as () => void)();
    (weeklyCheckbox.props['onToggle'] as () => void)();

    morningDeferred.resolve({ ok: false, reason: 'auth' });
    weeklyDeferred.resolve({ ok: false, reason: 'module-disabled' });
    await driver.settle();

    expect(runtimeHarness.clearScope).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledTimes(1);
    expect(onScopeRevoked).toHaveBeenCalledWith('auth');
    expect(onClose).toHaveBeenCalledTimes(1);

    // Reopen modal and verify locks were cleared so a fresh morning save runs
    actionsMock.setMorningNotice.mockResolvedValueOnce({
      ok: true,
      value: makeMorningState({ enabled: true }),
    });
    driver.render({ ...props, visible: false });
    const reopenedTree = driver.render({ ...props, visible: true });
    const reopenedMorning = requireByLabel(
      reopenedTree,
      stubComponents.CheckboxRow,
      t('meetings.settings.morning.enableLabel'),
    );
    (reopenedMorning.props['onToggle'] as () => void)();
    await driver.settle();
    expect(actionsMock.setMorningNotice).toHaveBeenCalledTimes(2);
  });
});
